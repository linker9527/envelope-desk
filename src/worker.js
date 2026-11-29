import { authState, currentSession, expiredCookie, initialize, sameOrigin, signIn } from './auth.js';
import { receiveMail } from './delivery.js';
import { agentApi } from './agent.js';
import { attachmentDisposition, detail, download, mailboxes, messages, MESSAGE_ID, ORIGINAL_UNAVAILABLE, removeMessage } from './inbox.js';

const STATIC = new Set(['/style.css', '/app.js']);
const DETAIL_PATH = new RegExp(`^/api/messages/(${MESSAGE_ID})(?:/(preview|original|attachments/(0|[1-9]\\d{0,2})))?$`);
const BASE_CSP = "default-src 'none'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'";

function protect(response, url, nonce) {
  const headers = new Headers(response.headers);
  headers.delete('ETag');
  headers.delete('Last-Modified');
  headers.set('Cache-Control', 'private, no-store, max-age=0');
  headers.set('Content-Security-Policy', nonce ? `${BASE_CSP}; script-src 'nonce-${nonce}' 'strict-dynamic'` : BASE_CSP);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  // Preserve the Origin header on same-origin HTML form submissions.
  headers.set('Referrer-Policy', 'same-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (url.protocol === 'https:') headers.set('Strict-Transport-Security', 'max-age=31536000');
  headers.append('Vary', 'Sec-Fetch-Site');
  return new Response(response.body, { status: response.status, headers });
}

const plain = (code, text) => new Response(text, { status: code, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
const error = (code, message) => Response.json({ error: message }, { status: code });
const absent = () => error(404, '没有找到这封邮件或附件。');
const originalUnavailable = () => Response.json({ error: '暂时无法读取邮件原件，请稍后重试。' }, {
  status: 503, headers: { 'Retry-After': '30' },
});

async function document(env, url, kind, status = 200, message = '') {
  const asset = await env.ASSETS.fetch(new URL(`/${kind}.html`, url));
  if (!asset.ok) throw new Error('Document asset unavailable');
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const text = (await asset.text())
    .replaceAll('__SCRIPT_NONCE__', nonce)
    .replace('__LOGIN_STATUS__', () => message.replace(/[&<>"']/g, (part) => escapes[part]));
  const headers = { 'Content-Type': 'text/html; charset=utf-8' };
  if (status === 429) headers['Retry-After'] = '60';
  return protect(new Response(text, { status, headers }), url, nonce);
}

function toRoot(headers) {
  return new Response(null, { status: 303, headers: { ...headers, Location: '/' } });
}

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;
  if (STATIC.has(path) && method === 'GET') return env.ASSETS.fetch(new URL(path, url));
  if (path === '/api-docs') {
    if (method !== 'GET' && method !== 'HEAD') return plain(405, '不支持此请求。');
    return env.ASSETS.fetch(new Request(new URL('/api-docs.html', url), { method }));
  }
  if (path === '/api/v1' || path.startsWith('/api/v1/')) return agentApi(request, env, url);
  const api = path.startsWith('/api/');
  const authForm = path === '/setup' || path === '/login' || path === '/logout';
  if (!api && !authForm && path !== '/') return plain(404, '页面不存在。');
  if (authForm) {
    if (method !== 'POST') return plain(405, '请使用表单提交。');
    if (!sameOrigin(request, url)) return plain(403, '请求来源不匹配。');
  }
  if (api) {
    const site = request.headers.get('Sec-Fetch-Site');
    if (site && site !== 'same-origin' && site !== 'none') return error(403, '请求来源不匹配。');
    if (method === 'DELETE' && !sameOrigin(request, url)) return error(403, '请求来源不匹配。');
    if (!request.headers.has('Cookie')) return error(401, '请先登录。');
  }

  const state = await authState(env);
  if (state.kind === 'unavailable') return plain(503, '登录服务暂不可用，请检查部署配置。');
  if (path === '/setup') {
    if (state.kind !== 'setup') return document(env, url, 'login', 409, '投递台已配置，请登录。');
    const outcome = await initialize(request, env);
    if (outcome.status === 303) return toRoot();
    return document(env, url, outcome.status === 409 ? 'login' : 'setup', outcome.status, outcome.message);
  }
  if (path === '/login') {
    if (state.kind === 'setup') return toRoot();
    const outcome = await signIn(request, env, state);
    if (outcome.cookie) return toRoot({ 'Set-Cookie': outcome.cookie });
    return document(env, url, 'login', outcome.status, outcome.message);
  }
  const session = await currentSession(request, env, state);
  if (path === '/logout') {
    if (session) await env.MAIL_DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session).run();
    return toRoot({ 'Set-Cookie': expiredCookie, 'Clear-Site-Data': '"cache", "storage"' });
  }
  if (path === '/' && method === 'GET') {
    return document(env, url, state.kind === 'setup' ? 'setup' : session ? 'inbox' : 'login');
  }
  if (!api) return plain(405, '不支持此请求。');
  if (!session) return error(401, '请先登录。');
  const match = DETAIL_PATH.exec(path);
  if (method === 'DELETE') {
    if (!match || match[2]) return absent();
    try {
      await removeMessage(env, match[1]);
    } catch {
      return error(503, '删除未完成，请稍后重试。');
    }
    return new Response(null, { status: 204 });
  }
  if (method !== 'GET') return error(405, '不支持此请求。');
  if (path === '/api/mailboxes') return Response.json({ items: await mailboxes(env) });
  if (path === '/api/messages') {
    const result = await messages(env, url.searchParams);
    return result ? Response.json(result) : error(400, '筛选条件不正确。');
  }
  if (!match) return absent();
  const [, id, resource, attachment] = match;
  if (!resource || resource === 'preview') {
    const result = await detail(env, id, resource === 'preview');
    if (result === ORIGINAL_UNAVAILABLE) return originalUnavailable();
    return result ? Response.json(result) : absent();
  }
  const result = await download(env, id, attachment === undefined ? null : Number(attachment));
  if (result === ORIGINAL_UNAVAILABLE) return originalUnavailable();
  if (!result) return absent();
  return new Response(result.body, { headers: {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(result.size),
    'Content-Disposition': attachmentDisposition(result.name),
  } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        if (request.method !== 'GET') return protect(plain(400, '请通过 HTTPS 访问。'), url);
        url.protocol = 'https:';
        return protect(Response.redirect(url.toString(), 308), url);
      }
      const response = await route(request, env, url);
      return response.headers.has('Content-Security-Policy') ? response : protect(response, url);
    } catch {
      return protect(plain(500, '暂时无法读取投递台，请稍后再试。'), url);
    }
  },
  email: receiveMail,
};
