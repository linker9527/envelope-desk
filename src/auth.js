import { boundedBytes } from './delivery.js';

const COOKIE = '__Host-mail-session';
const COOKIE_OPTIONS = 'Path=/; Secure; HttpOnly; SameSite=Strict';
const SESSION_SECONDS = 8 * 60 * 60;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_VERSION = 1;
const KDF_ROUNDS = 100_000;
const encoder = new TextEncoder();

const validKey = (value) => typeof value === 'string' && value.length === 43 && KEY.test(value);
const base64 = (bytes) => btoa(String.fromCharCode(...bytes));
const randomKey = () => base64(crypto.getRandomValues(new Uint8Array(32))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const result = (status, message) => ({ status, message });
export const expiredCookie = `${COOKIE}=; Max-Age=0; ${COOKIE_OPTIONS}`;

export async function authState(env) {
  const owner = await env.MAIL_DB.prepare('SELECT version, salt, verifier FROM owner_password WHERE id = 1').first();
  const secret = env.MAIL_AUTH_SECRET;
  const setupKey = env.MAIL_SETUP_KEY;
  if (owner) {
    if (!validKey(secret) || owner.version !== VERIFIER_VERSION || !validKey(owner.salt) ||
        !/^[A-Za-z0-9+/]{43}=$/.test(owner.verifier)) return { kind: 'unavailable' };
    return { kind: 'ready', owner, secret };
  }
  if (env.MAIL_ALLOW_LEGACY_LOGIN === 'true' && validKey(env.MAIL_PASSWORD)) {
    return { kind: 'legacy', secret: env.MAIL_PASSWORD };
  }
  const canSetup = validKey(secret) && validKey(setupKey) && secret !== setupKey &&
    secret !== env.MAIL_AGENT_KEY && setupKey !== env.MAIL_AGENT_KEY &&
    secret !== env.MAIL_PASSWORD && setupKey !== env.MAIL_PASSWORD;
  return { kind: canSetup ? 'setup' : 'unavailable' };
}

function sessionToken(request) {
  const values = (request.headers.get('Cookie') ?? '').split(';')
    .map((entry) => entry.trim()).filter((entry) => entry.startsWith(`${COOKIE}=`));
  if (values.length !== 1) return null;
  const value = values[0].slice(COOKIE.length + 1);
  return validKey(value) ? value : null;
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}

async function passwordVerifier(password, secret, salt) {
  const peppered = await hmac(secret, `mail-owner-password:v1:${password}`);
  const key = await crypto.subtle.importKey('raw', peppered, 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: KDF_ROUNDS,
  }, key, 256));
}

async function sessionHash(token, state) {
  const scope = state.kind === 'legacy' ? 'mail-session' : `mail-session:v1:${state.owner.salt}`;
  return base64(await hmac(state.secret, `${scope}:${token}`));
}

export async function currentSession(request, env, state) {
  if (state.kind !== 'ready' && state.kind !== 'legacy') return null;
  const token = sessionToken(request);
  if (!token) return null;
  const hash = await sessionHash(token, state);
  const row = await env.MAIL_DB.prepare('SELECT token_hash FROM sessions WHERE token_hash = ? AND expires_ms > ?')
    .bind(hash, Date.now()).first();
  return row?.token_hash ?? null;
}

export function sameOrigin(request, url) {
  const site = request.headers.get('Sec-Fetch-Site');
  return request.headers.get('Origin') === url.origin && (!site || site === 'same-origin');
}

async function readAuthForm(request, env, action) {
  const type = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return result(415, '请使用页面表单提交。');
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = await env.LOGIN_LIMIT.limit({ key: `${action}:${ip}` });
  if (!limit.success) return result(429, '尝试次数过多，请稍后再试。');
  const bytes = await boundedBytes(request.body, 4_096);
  if (!bytes) return result(413, '表单内容过长。');
  return { form: new URLSearchParams(new TextDecoder().decode(bytes)) };
}

function singleField(form, name) {
  const values = form.getAll(name);
  return values.length === 1 ? values[0] : null;
}

export async function initialize(request, env) {
  const submitted = await readAuthForm(request, env, 'setup');
  if (!submitted.form) return submitted;
  const setupKey = singleField(submitted.form, 'setupKey');
  if (!validKey(setupKey) || !crypto.subtle.timingSafeEqual(encoder.encode(setupKey), encoder.encode(env.MAIL_SETUP_KEY))) {
    return result(401, '初始化密钥不正确。');
  }
  const password = singleField(submitted.form, 'password');
  if (!password || password.length < 8 || password.length > 128 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password) || /[\u0000-\u001f\u007f]/.test(password)) {
    return result(400, '密码须为 8–128 位，并同时包含英文字母和数字。');
  }
  if (password !== singleField(submitted.form, 'confirmation')) return result(400, '两次输入的密码不一致。');
  if ([env.MAIL_SETUP_KEY, env.MAIL_AUTH_SECRET, env.MAIL_AGENT_KEY, env.MAIL_PASSWORD].includes(password)) {
    return result(400, '请设置一个独立的新密码。');
  }
  const salt = randomKey();
  const verifier = base64(await passwordVerifier(password, env.MAIL_AUTH_SECRET, salt));
  const saved = await env.MAIL_DB.prepare(`INSERT INTO owner_password (id, version, salt, verifier)
    VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING`).bind(VERIFIER_VERSION, salt, verifier).run();
  return saved.meta.changes === 1 ? { status: 303 } : result(409, '投递台已初始化，请登录。');
}

export async function signIn(request, env, state) {
  const submitted = await readAuthForm(request, env, 'login');
  if (!submitted.form) return submitted;
  const password = singleField(submitted.form, 'password');
  const matches = state.kind === 'legacy'
    ? validKey(password) && crypto.subtle.timingSafeEqual(encoder.encode(password), encoder.encode(state.secret))
    : Boolean(password && password.length <= 128 && crypto.subtle.timingSafeEqual(
      await passwordVerifier(password, state.secret, state.owner.salt), Uint8Array.from(atob(state.owner.verifier), (char) => char.charCodeAt(0)),
    ));
  if (!matches) return result(401, '密码不正确，请重试。');

  const token = randomKey();
  const now = Date.now();
  const db = env.MAIL_DB;
  const statements = [db.prepare('DELETE FROM sessions WHERE expires_ms <= ?').bind(now)];
  const old = sessionToken(request);
  if (old) statements.push(db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sessionHash(old, state)));
  statements.push(db.prepare('INSERT INTO sessions (token_hash, expires_ms) VALUES (?, ?)')
    .bind(await sessionHash(token, state), now + SESSION_SECONDS * 1_000));
  await db.batch(statements);
  return { cookie: `${COOKIE}=${token}; Max-Age=${SESSION_SECONDS}; ${COOKIE_OPTIONS}` };
}
