import { boundedBytes } from './delivery.js';

const COOKIE = '__Host-mail-session';
const COOKIE_OPTIONS = 'Path=/; Secure; HttpOnly; SameSite=Strict';
const SESSION_SECONDS = 8 * 60 * 60;
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

export const passwordConfigured = (env) => typeof env.MAIL_PASSWORD === 'string' && CREDENTIAL.test(env.MAIL_PASSWORD);
export const expiredCookie = `${COOKIE}=; Max-Age=0; ${COOKIE_OPTIONS}`;

function sessionToken(request) {
  const values = (request.headers.get('Cookie') ?? '').split(';')
    .map((entry) => entry.trim()).filter((entry) => entry.startsWith(`${COOKIE}=`));
  if (values.length !== 1) return null;
  const value = values[0].slice(COOKIE.length + 1);
  return CREDENTIAL.test(value) ? value : null;
}

async function sessionHash(token, password) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`mail-session:${token}`));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

export async function currentSession(request, env) {
  const token = sessionToken(request);
  if (!token) return null;
  const hash = await sessionHash(token, env.MAIL_PASSWORD);
  const row = await env.MAIL_DB.prepare('SELECT token_hash FROM sessions WHERE token_hash = ? AND expires_ms > ?')
    .bind(hash, Date.now()).first();
  return row?.token_hash ?? null;
}

export function sameOrigin(request, url) {
  const site = request.headers.get('Sec-Fetch-Site');
  return request.headers.get('Origin') === url.origin && (!site || site === 'same-origin');
}

export async function signIn(request, env) {
  const type = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return { status: 415, message: '请使用登录表单提交密码。' };

  const key = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = await env.LOGIN_LIMIT.limit({ key });
  if (!limit.success) return { status: 429, message: '尝试次数过多，请稍后再试。' };

  const bytes = await boundedBytes(request.body, 2_048);
  if (!bytes) return { status: 413, message: '表单内容过长。' };
  const values = new URLSearchParams(new TextDecoder().decode(bytes)).getAll('password');
  if (values.length !== 1 || !CREDENTIAL.test(values[0]) ||
      !crypto.subtle.timingSafeEqual(encoder.encode(values[0]), encoder.encode(env.MAIL_PASSWORD))) {
    return { status: 401, message: '密码不正确，请重试。' };
  }

  const random = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...random)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const now = Date.now();
  const db = env.MAIL_DB;
  const statements = [db.prepare('DELETE FROM sessions WHERE expires_ms <= ?').bind(now)];
  const old = sessionToken(request);
  if (old) statements.push(db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sessionHash(old, env.MAIL_PASSWORD)));
  statements.push(db.prepare('INSERT INTO sessions (token_hash, expires_ms) VALUES (?, ?)')
    .bind(await sessionHash(token, env.MAIL_PASSWORD), now + SESSION_SECONDS * 1_000));
  await db.batch(statements);
  return { cookie: `${COOKIE}=${token}; Max-Age=${SESSION_SECONDS}; ${COOKIE_OPTIONS}` };
}
