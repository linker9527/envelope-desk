import { addressParts, attachmentInfo, configuredRecipients, INLINE_PREVIEW_BYTES, MAX_MAIL_BYTES,
  parseMime, preview, rawKey } from './delivery.js';

export const MESSAGE_ID = '[a-f0-9]{64}';
export const ORIGINAL_UNAVAILABLE = Symbol('original unavailable');
const PAGE_SIZE = 30;
const CURSOR = new RegExp(`^(\\d{1,16})\\.(${MESSAGE_ID})$`);
const SUMMARY = `m.id, m.received_ms AS received, m.sender, m.header_from AS headerFrom,
  m.subject, m.snippet, b.address, b.domain`;

export async function mailboxes(env) {
  const entries = new Map([...configuredRecipients(env.MAIL_RECIPIENTS)]
    .map(([address, domain]) => [address, { address, domain, count: 0 }]));
  const { results } = await env.MAIL_DB.prepare('SELECT address, domain, message_count AS count FROM mailboxes').all();
  for (const row of results) entries.set(row.address, row);
  return [...entries.values()].sort((a, b) => a.domain.localeCompare(b.domain) || a.address.localeCompare(b.address));
}

export async function messages(env, params) {
  const domain = params.get('domain');
  const address = params.get('address');
  const before = params.get('before');
  const cursor = before === null ? null : CURSOR.exec(before);
  if ((domain !== null && addressParts(`x@${domain}`)?.domain !== domain) ||
      (address !== null && addressParts(address)?.address !== address) ||
      (before !== null && (!cursor || !Number.isSafeInteger(Number(cursor[1]))))) return null;

  const where = [];
  const bindings = [];
  if (domain !== null) {
    where.push('m.domain = ?');
    bindings.push(domain);
  }
  if (address !== null) {
    where.push('m.mailbox_id = (SELECT id FROM mailboxes WHERE address = ?)');
    bindings.push(address);
  }
  if (cursor) {
    where.push('(m.received_ms, m.id) < (?, ?)');
    bindings.push(Number(cursor[1]), cursor[2]);
  }
  const { results } = await env.MAIL_DB.prepare(`SELECT ${SUMMARY}
    FROM messages m JOIN mailboxes b ON b.id = m.mailbox_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY m.received_ms DESC, m.id DESC LIMIT ?`).bind(...bindings, PAGE_SIZE + 1).all();
  const items = results.slice(0, PAGE_SIZE);
  const last = items.at(-1);
  return { items, next: results.length > PAGE_SIZE ? `${last.received}.${last.id}` : null };
}

async function originalBytes(env, id, expectedSize) {
  if (expectedSize > MAX_MAIL_BYTES) return null;
  const bytes = await env.MAIL_RAW_KV.get(rawKey(id), { type: 'arrayBuffer', cacheTtl: 30 });
  return bytes?.byteLength === expectedSize ? bytes : null;
}

export async function agentMessages(env, { address, from, subject, after, before, cursor, limit }) {
  const where = ['m.mailbox_id = (SELECT id FROM mailboxes WHERE address = ?)'];
  const bindings = [address];
  if (from) { where.push('m.sender = ? COLLATE NOCASE'); bindings.push(from); }
  if (subject) { where.push('instr(lower(m.subject), lower(?)) > 0'); bindings.push(subject); }
  if (after !== null) { where.push('m.received_ms >= ?'); bindings.push(after); }
  if (before !== null) { where.push('m.received_ms < ?'); bindings.push(before); }
  if (cursor) { where.push('(m.received_ms, m.id) < (?, ?)'); bindings.push(...cursor); }
  const { results } = await env.MAIL_DB.prepare(`SELECT ${SUMMARY}
    FROM messages m JOIN mailboxes b ON b.id = m.mailbox_id
    WHERE ${where.join(' AND ')} ORDER BY m.received_ms DESC, m.id DESC LIMIT ?`)
    .bind(...bindings, limit + 1).all();
  return { items: results.slice(0, limit), hasMore: results.length > limit };
}

export async function agentDetail(env, id, addresses) {
  const row = await env.MAIL_DB.prepare(`SELECT ${SUMMARY}, m.body, m.body_state AS bodyState,
    m.attachments, m.raw_size AS rawSize FROM messages m JOIN mailboxes b ON b.id = m.mailbox_id
    WHERE m.id = ? AND b.address IN (${addresses.map(() => '?').join(',')})`).bind(id, ...addresses).first();
  if (!row) return null;
  const bytes = await originalBytes(env, id, row.rawSize);
  if (!bytes) return ORIGINAL_UNAVAILABLE;
  const rendered = await preview(bytes, true).catch(() => null);
  return { ...row, attachments: JSON.parse(row.attachments), ...rendered,
    htmlText: rendered?.htmlText ?? '', htmlTextClipped: rendered?.htmlTextClipped ?? false };
}

export async function detail(env, id, loadPreview = false) {
  const row = await env.MAIL_DB.prepare(`SELECT ${SUMMARY}, m.body, m.body_state AS bodyState,
    m.attachments, m.raw_size AS rawSize FROM messages m JOIN mailboxes b ON b.id = m.mailbox_id
    WHERE m.id = ?`).bind(id).first();
  if (!row) return null;
  const deferred = row.bodyState === 'raw-only' && row.rawSize > INLINE_PREVIEW_BYTES;
  const data = { ...row, attachments: JSON.parse(row.attachments), deferred };
  if (!loadPreview || !deferred) return data;

  const bytes = await originalBytes(env, id, row.rawSize);
  if (!bytes) return ORIGINAL_UNAVAILABLE;
  const rendered = await preview(bytes).catch(() => null);
  return { ...data, ...rendered, deferred: false };
}

export async function download(env, id, part) {
  const row = await env.MAIL_DB.prepare('SELECT raw_size AS rawSize FROM messages WHERE id = ?').bind(id).first();
  if (!row) return null;
  if (part === null) {
    const body = await env.MAIL_RAW_KV.get(rawKey(id), { type: 'stream', cacheTtl: 30 });
    return body ? { body, name: `message-${id.slice(0, 12)}.eml`, size: row.rawSize } : ORIGINAL_UNAVAILABLE;
  }
  const bytes = await originalBytes(env, id, row.rawSize);
  if (!bytes) return ORIGINAL_UNAVAILABLE;
  const mail = await parseMime(bytes).catch(() => null);
  const file = mail?.attachments[part];
  return file ? { body: file.content, ...attachmentInfo(file, part) } : null;
}

export async function removeMessage(env, id) {
  const db = env.MAIL_DB;
  const row = await db.prepare('SELECT id FROM messages WHERE id = ?').bind(id).first();
  if (!row) return;

  // Keep the record for retry until KV acknowledges the deletion.
  await env.MAIL_RAW_KV.delete(rawKey(row.id));
  await db.prepare('DELETE FROM messages WHERE id = ?').bind(row.id).run();
}

export function attachmentDisposition(name) {
  const fallback = name.replace(/[^A-Za-z0-9._ -]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
