import { compile } from 'html-to-text';
import PostalMime, { decodeWords } from 'postal-mime';

export const MAX_MAIL_BYTES = 8 * 1024 * 1024;
export const INLINE_PREVIEW_BYTES = 64 * 1024;
const BODY_LIMIT = 48_000;
const HTML_LIMIT = 120_000;
const MIME_LIMITS = {
  maxNestingDepth: 20,
  maxHeadersSize: 128 * 1024,
  maxPartCount: 160,
  forceRfc822Attachments: true,
};

const toText = compile({
  wordwrap: false,
  limits: { maxInputLength: HTML_LIMIT, maxDepth: 40, maxChildNodes: 1_000 },
  selectors: [
    ...['img', 'svg', 'style', 'script', 'iframe', 'form'].map((selector) => ({ selector, format: 'skip' })),
    { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
  ],
});

export function addressParts(value) {
  if (typeof value !== 'string' || value.length > 254) return null;
  const at = value.lastIndexOf('@');
  const local = value.slice(0, at);
  const domain = value.slice(at + 1).toLowerCase();
  if (at < 1 || at > 64 || !/^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+$/.test(local)) return null;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)) return null;
  return { address: `${local}@${domain}`, domain };
}

export function configuredRecipients(value) {
  const addresses = new Map();
  for (const entry of (value ?? '').split(',')) {
    if (!entry.trim()) continue;
    const recipient = addressParts(entry.trim());
    if (!recipient) throw new Error('Invalid MAIL_RECIPIENTS configuration');
    addresses.set(recipient.address, recipient.domain);
  }
  return addresses;
}

export async function boundedBytes(stream, max) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const pieces = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return null;
      }
      if (value.byteLength) pieces.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (pieces.length === 1) return pieces[0];
  const buffer = new Uint8Array(size);
  let offset = 0;
  for (const piece of pieces) {
    buffer.set(piece, offset);
    offset += piece.length;
  }
  return buffer;
}

export async function sha256Hex(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const clean = (value) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').toWellFormed();
const short = (value, size) => clean((value ?? '').slice(0, size * 2)).replace(/\s+/gu, ' ').trim().slice(0, size).toWellFormed();

function filename(attachment, index) {
  const name = short(attachment.filename, 160).replace(/[\\/:*?"<>|]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  if (!name || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) return `attachment-${index + 1}.bin`;
  return name;
}

export function attachmentInfo(file, index) {
  return { name: filename(file, index), size: file.content.byteLength };
}

export const parseMime = (bytes) => PostalMime.parse(bytes, MIME_LIMITS);

function headerText(headers, name, size) {
  try {
    return short(decodeWords((headers.get(name) ?? '').slice(0, 2_048)), size);
  } catch {
    return '';
  }
}

export async function preview(bytes, includeHtmlText = false) {
  const mail = await parseMime(bytes);
  const rawText = mail.text?.trim() ? mail.text : '';
  const html = !rawText || includeHtmlText ? (mail.html ?? '') : '';
  const converted = (rawText && includeHtmlText) || !rawText ? toText(html.slice(0, HTML_LIMIT)) : '';
  const text = rawText || converted;
  const body = clean(text.slice(0, BODY_LIMIT)).replace(/\r\n?/g, '\n').trim();
  const from = mail.from?.address ? [mail.from.name, `<${mail.from.address}>`].filter(Boolean).join(' ') : '';
  return {
    subject: short(mail.subject, 240),
    headerFrom: short(from, 320),
    body,
    ...(includeHtmlText && { htmlText: clean(converted.slice(0, BODY_LIMIT)).replace(/\r\n?/g, '\n').trim(),
      htmlTextClipped: converted.length > BODY_LIMIT || html.length > HTML_LIMIT }),
    snippet: short(body, 160),
    bodyState: text.length > BODY_LIMIT || html.length > HTML_LIMIT ? 'clipped' : 'ok',
    attachments: mail.attachments.map(attachmentInfo),
  };
}

export const rawKey = (id) => `messages/${id}.eml`;

export async function receiveMail(message, env) {
  const received = Date.now();
  const to = addressParts(message.to);
  const acceptRouted = env.MAIL_ACCEPT_ROUTED === 'true';
  if (!to || (!acceptRouted && !configuredRecipients(env.MAIL_RECIPIENTS).has(to.address))) {
    message.setReject('Recipient not configured');
    return;
  }
  if (message.rawSize > MAX_MAIL_BYTES) {
    message.setReject('Message exceeds the 8 MiB limit');
    return;
  }
  const bytes = await boundedBytes(message.raw, MAX_MAIL_BYTES);
  if (!bytes) {
    message.setReject('Message exceeds the 8 MiB limit');
    return;
  }

  const sender = short(message.from, 320);
  const rawHash = await sha256Hex(bytes);
  const fingerprint = await sha256Hex(new TextEncoder().encode(`${to.address}\0${sender}\0${rawHash}`));
  const db = env.MAIL_DB;
  const existing = await db.prepare('SELECT id FROM messages WHERE delivery_fingerprint = ?').bind(fingerprint).first();
  if (existing) return;

  // A redelivery after deletion must not reuse a key targeted by a delayed delete request.
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const key = rawKey(id);
  const kv = env.MAIL_RAW_KV;
  const data = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
  const headersOnly = () => ({
    subject: headerText(message.headers, 'subject', 240), headerFrom: headerText(message.headers, 'from', 320),
    body: '', snippet: '', bodyState: 'raw-only', attachments: [],
  });
  const mail = bytes.byteLength <= INLINE_PREVIEW_BYTES ? await preview(bytes).catch(headersOnly) : headersOnly();

  try {
    await kv.put(key, data);
    const [, indexed] = await db.batch([
      db.prepare('INSERT INTO mailboxes (address, domain) VALUES (?, ?) ON CONFLICT(address) DO NOTHING')
        .bind(to.address, to.domain),
      db.prepare(`INSERT INTO messages (
        id, mailbox_id, domain, received_ms, sender, header_from, subject, snippet, body, body_state, attachments, raw_size,
        delivery_fingerprint
      ) VALUES (?, (SELECT id FROM mailboxes WHERE address = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(delivery_fingerprint) DO NOTHING`)
        .bind(id, to.address, to.domain, received, sender, mail.headerFrom, mail.subject, mail.snippet,
          mail.body, mail.bodyState, JSON.stringify(mail.attachments), bytes.byteLength, fingerprint),
    ]);
    if (!indexed.meta.changes) await kv.delete(key);
  } catch (error) {
    try {
      // Check the index before discarding a private original after an ambiguous write failure.
      const published = await db.prepare('SELECT id FROM messages WHERE id = ?').bind(id).first();
      if (!published) await kv.delete(key);
    } catch {
      console.warn('Could not check or remove an unpublished mail original');
    }
    throw error;
  }
}
