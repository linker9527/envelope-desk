import { addressParts, configuredRecipients } from './delivery.js';
import { agentDetail, agentMessages, MESSAGE_ID, ORIGINAL_UNAVAILABLE } from './inbox.js';

const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const detailPath = new RegExp(`^/api/v1/messages/(${MESSAGE_ID})$`);
const cursorPattern = /^([a-f0-9]{64})\.([0-9]{1,16})\.([a-f0-9]{64})$/;
const fields = new Set(['address', 'from', 'subject', 'receivedAfter', 'receivedBefore', 'limit', 'cursor']);
const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const encoder = new TextEncoder();
const digest = (value) => crypto.subtle.digest('SHA-256', encoder.encode(value));
const hex = (bytes) => Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join('');
const error = (status, message, headers) => Response.json({ error: message }, { status, headers });
const invalid = () => error(400, '请指定完整收件地址，并检查搜索条件与分页游标。');

function timestamp(value) {
  if (value === null) return null;
  if (!isoPattern.test(value)) return NaN;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) return NaN;
  return ms;
}

async function search(requestUrl, env, allowed) {
  const params = requestUrl.searchParams;
  const seen = new Set();
  for (const name of params.keys()) {
    if (!fields.has(name) || seen.has(name)) return invalid();
    seen.add(name);
  }
  const address = addressParts(params.get('address'))?.address;
  if (!address) return invalid();
  if (!allowed.has(address)) return error(403, '此 Key 未获准读取该邮箱。');
  const sender = params.get('from');
  const from = sender === null ? null : addressParts(sender)?.address;
  const subject = params.get('subject')?.trim() ?? null;
  const after = timestamp(params.get('receivedAfter'));
  const before = timestamp(params.get('receivedBefore'));
  const pageSize = params.get('limit') ?? '20';
  if (from === undefined || (subject !== null && (!subject || subject.length > 240 || /[\u0000-\u001f]/.test(subject))) ||
      Number.isNaN(after) || Number.isNaN(before) || (after !== null && before !== null && after >= before) ||
      !/^(?:[1-9]|[1-4][0-9]|50)$/.test(pageSize)) return invalid();
  const scope = hex(await digest(JSON.stringify([address, from, subject, after, before])));
  const token = params.get('cursor');
  const match = token === null ? null : cursorPattern.exec(token);
  if (token !== null && (!match || match[1] !== scope || !Number.isSafeInteger(Number(match[2])))) return invalid();
  const { items, hasMore } = await agentMessages(env, { address, from, subject, after, before,
    cursor: match ? [Number(match[2]), match[3]] : null, limit: Number(pageSize) });
  const last = items.at(-1);
  return Response.json({ items, next: hasMore ? `${scope}.${last.received}.${last.id}` : null });
}

export async function agentApi(request, env, url) {
  const allowed = configuredRecipients(env.MAIL_AGENT_ADDRESSES);
  const secret = env.MAIL_AGENT_KEY;
  if (typeof secret !== 'string' || !keyPattern.test(secret) ||
      [env.MAIL_PASSWORD, env.MAIL_SETUP_KEY, env.MAIL_AUTH_SECRET].includes(secret) || !allowed.size || allowed.size > 50) {
    return error(503, 'Agent API 尚未启用。');
  }
  const supplied = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!supplied || !crypto.subtle.timingSafeEqual(await digest(supplied), await digest(secret))) {
    return error(401, '需要有效的 Agent API Key。', { 'WWW-Authenticate': 'Bearer' });
  }
  if (request.method !== 'GET') return error(405, 'Agent API 仅支持读取。', { Allow: 'GET' });
  if (url.pathname === '/api/v1/mailboxes') {
    return Response.json({ items: [...allowed].map(([address, domain]) => ({ address, domain })).sort((a, b) => a.address.localeCompare(b.address)) });
  }
  if (url.pathname === '/api/v1/messages') return search(url, env, allowed);
  const id = detailPath.exec(url.pathname)?.[1];
  if (!id) return error(404, '没有找到此接口。');
  const result = await agentDetail(env, id, [...allowed.keys()]);
  if (result === ORIGINAL_UNAVAILABLE) return error(503, '暂时无法读取邮件原件，请稍后重试。', { 'Retry-After': '30' });
  return result ? Response.json(result) : error(404, '没有找到这封邮件。');
}
