import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { removeMessage } from '../src/inbox.js';

const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const legacyPassword = randomBytes(32).toString('base64url');
const legacy = process.env.MAIL_TEST_LEGACY === 'true';
let password = legacy ? legacyPassword : 'Sample7a';
const wrongPassword = randomBytes(32).toString('base64url');
const boxes = ['letters+test@example.com', 'office@example.com', 'ops@example.net'];
const from = 'operator@example.org';
const subject = '=?UTF-8?B?5oqV6YCS56Gu6K6k?=';
const raw = [
  `From: Test Sender <${from}>`, 'To: visible@example.org', `Subject: ${subject}`,
  'Message-ID: <test-multipart@example.org>', 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="desk"', '', '--desk',
  'Content-Type: text/plain; charset=utf-8', '', 'Confirmed delivery. Keep this reference: 8102.', '', '--desk',
  'Content-Type: text/plain; name="notice.txt"', 'Content-Transfer-Encoding: base64',
  'Content-Disposition: attachment; filename="notice.txt"', '', 'cHJpdmF0ZSBub3RpY2U=', '--desk--', '',
].join('\r\n');
const htmlOnly = [
  `From: Postal Service <${from}>`, 'To: visible@example.org', 'Subject: Postal receipt',
  'Message-ID: <test-html@example.org>', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '',
  '<p>Stamped &amp; sorted.</p><img src="https://image.example.invalid/pixel.png" alt="Remote image">', '',
].join('\r\n');

function run(args, env) {
  return execFileSync(process.execPath, [wrangler, ...args], { env, timeout: 30_000, encoding: 'utf8' });
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    execFileSync('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    process.kill(-child.pid, 'SIGTERM');
  }
}

test('KV 删除失败时保留 D1 索引，重试成功后移除', async () => {
  const id = 'a'.repeat(64);
  let indexed = true;
  let attempts = 0;
  const env = {
    MAIL_RAW_KV: { async delete(key) {
      assert.equal(key, `messages/${id}.eml`);
      if (++attempts === 1) throw new Error('KV temporarily unavailable');
    } },
    MAIL_DB: { prepare(sql) {
      return { bind(value) {
        assert.equal(value, id);
        if (sql.startsWith('SELECT')) return { first: async () => indexed ? { id } : null };
        assert.match(sql, /^DELETE FROM messages/);
        return { run: async () => { indexed = false; } };
      } };
    } },
  };
  await assert.rejects(removeMessage(env, id), /KV temporarily unavailable/);
  assert.equal(indexed, true);
  await removeMessage(env, id);
  assert.equal(indexed, false);
  assert.equal(attempts, 2);
});

test('收件、分类和访问控制', async (t) => {
  const root = await mkdtemp(path.join(path.resolve('.wrangler'), 'test-').replace(/test-$/, 'inbox-'));
  const persist = path.join(root, 'data');
  const secrets = path.join(root, '.dev.vars');
  const agentKey = randomBytes(32).toString('base64url');
  const setupKey = randomBytes(32).toString('base64url');
  const authSecret = randomBytes(32).toString('base64url');
  const authBindings = legacy ? { MAIL_PASSWORD: legacyPassword } : {
    MAIL_PASSWORD: legacyPassword, MAIL_SETUP_KEY: setupKey, MAIL_AUTH_SECRET: authSecret,
  };
  const bindings = { ...authBindings, MAIL_AGENT_KEY: agentKey, MAIL_AGENT_ADDRESSES: `${boxes[0]},${boxes[2]}` };
  await writeFile(secrets, Object.entries(bindings).map(([name, value]) => `${name}="${value}"\n`).join(''));
  const env = { ...process.env, TMP: root, TEMP: root, TMPDIR: root, WRANGLER_SEND_METRICS: 'false' };
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const execute = (sql) => run(['d1', 'execute', 'MAIL_DB', '--local', '--persist-to', persist, '--command', sql], env);
  const kvKeys = () => JSON.parse(run(['kv', 'key', 'list', '--local', '--binding', 'MAIL_RAW_KV',
    '--persist-to', persist, '--prefix', 'messages/'], env)).map((entry) => entry.name);
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  delete config.routes;
  config.vars.MAIL_ALLOW_LEGACY_LOGIN = legacy ? 'true' : 'false';
  config.vars.MAIL_ACCEPT_ROUTED = process.env.MAIL_TEST_ACCEPT_ROUTED === 'true' ? 'true' : 'false';
  config.secrets = { required: Object.keys(bindings) };
  config.main = path.resolve(config.main);
  config.assets.directory = path.resolve(config.assets.directory);
  const localConfig = path.join(root, 'wrangler.json');
  await writeFile(localConfig, JSON.stringify(config));
  run(['d1', 'migrations', 'apply', 'MAIL_DB', '--local', '--persist-to', persist], env);
  const child = spawn(process.execPath, [wrangler, 'dev', '--config', localConfig, '--local', '--ip', '127.0.0.1', '--port', String(port),
    '--persist-to', persist, '--env-file', secrets, '--var', `MAIL_RECIPIENTS:${boxes.join(',')}`], {
    env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => { output = (output + data).slice(-12_000); });
  child.stderr.on('data', (data) => { output = (output + data).slice(-12_000); });
  t.after(async () => {
    stop(child);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const get = (route, cookie = '', headers = {}) => fetch(`${origin}${route}`, { headers: { ...headers, ...(cookie && { Cookie: cookie }) } });
  const post = (route, form, cookie = '', fromOrigin = origin) => fetch(`${origin}${route}`, {
    method: 'POST', body: new URLSearchParams(form), redirect: 'manual',
    headers: { Origin: fromOrigin, ...(cookie && { Cookie: cookie }) },
  });
  const submit = (to, source = raw) => {
    const params = new URLSearchParams({ from, to });
    return fetch(`${origin}/cdn-cgi/local/email?${params}`, { method: 'POST', body: source });
  };
  const checkPrivate = (response) => {
    assert.match(response.headers.get('Cache-Control'), /\bno-store\b/i);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  };
  async function signIn() {
    const response = await post('/login', { password });
    assert.equal(response.status, 303, await response.text());
    const cookie = response.headers.get('Set-Cookie');
    assert.match(cookie, /^__Host-mail-session=([\w-]{43}); Max-Age=28800; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
    assert.equal(response.headers.get('Location'), '/');
    return cookie.split(';')[0];
  }

  let ready;
  for (let attempt = 0; attempt < 120 && child.exitCode === null; attempt++) {
    ready = await get('/').then((response) => response.ok, () => false);
    if (ready) break;
    await delay(250);
  }
  assert.equal(ready, true, output);
  let session;
  let item;

  if (!legacy && process.env.MAIL_TEST_BROWSER) {
    await t.test('初始化页在桌面和手机均能输入并检查两次密码', async () => {
      const { chromium } = await import('playwright-core');
      const browser = await chromium.launch({ channel: process.env.MAIL_TEST_BROWSER, args: ['--disable-background-networking'] });
      try {
        const artifacts = path.resolve('artifacts');
        await mkdir(artifacts, { recursive: true });
        for (const [width, height] of [[1440, 900], [390, 844]]) {
          const page = await browser.newPage({ viewport: { width, height } });
          try {
            await page.goto(origin);
            await page.getByRole('heading', { name: '初始化投递台' }).waitFor();
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
            await page.screenshot({ path: path.join(artifacts, `setup-${width}.png`), fullPage: true });
            await page.getByLabel('初始化密钥', { exact: true }).fill(setupKey);
            await page.getByLabel('新密码', { exact: true }).fill('LettersOnly');
            assert.equal(await page.locator('#password').evaluate((input) => input.validity.patternMismatch), true);
            await page.getByLabel('新密码', { exact: true }).fill(password);
            assert.equal(await page.locator('#password').evaluate((input) => input.checkValidity()), true);
            const confirmation = page.getByLabel('确认新密码', { exact: true });
            await confirmation.fill('Other123');
            await page.getByRole('button', { name: '保存并前往登录' }).click();
            assert.match(await confirmation.evaluate((input) => input.validationMessage), /两次输入的密码不一致/);
          } finally {
            await page.close();
          }
        }
      } finally {
        await browser.close();
      }
    });
  }

  if (!legacy) {
    await t.test('首次初始化校验密钥、密码规则和确认，且只接受一次有效提交', async () => {
      const setupPage = await get('/');
      checkPrivate(setupPage);
      const html = await setupPage.text();
      assert.match(html, /初始化投递台/);
      assert.ok(!html.includes(setupKey) && !html.includes(authSecret));
      assert.equal((await get('/api/messages')).status, 401);
      assert.equal((await get('/api-docs')).status, 200);
      const staleToken = randomBytes(32).toString('base64url');
      const oldHash = createHmac('sha256', legacyPassword).update(`mail-session:${staleToken}`).digest('base64');
      execute(`INSERT INTO sessions (token_hash, expires_ms) VALUES ('${oldHash}', ${Date.now() + 600_000})`);
      const staleCookie = `__Host-mail-session=${staleToken}`;
      assert.equal((await get('/api/messages', staleCookie)).status, 401);
      const form = { setupKey, password, confirmation: password };
      assert.equal((await post('/setup', form, '', 'https://other.example.org')).status, 403);
      assert.equal((await post('/setup', { ...form, setupKey: wrongPassword })).status, 401);
      for (const candidate of ['Sample7', 'LettersOnly', '12345678']) {
        assert.equal((await post('/setup', { ...form, password: candidate, confirmation: candidate })).status, 400);
      }
      const mismatch = await post('/setup', { ...form, confirmation: 'Other123' });
      assert.equal(mismatch.status, 400);
      assert.match(await mismatch.text(), /两次输入的密码不一致/);
      const submissions = await Promise.all([form, { ...form, password: 'Another1', confirmation: 'Another1' }]
        .map((entry) => post('/setup', entry)));
      assert.deepEqual(submissions.map((response) => response.status).sort(), [303, 409]);
      assert.ok(submissions.every((response) => !response.headers.has('Set-Cookie')));
      const losingPassword = submissions[0].status === 303 ? 'Another1' : password;
      password = submissions[0].status === 303 ? password : 'Another1';
      assert.match(await (await get('/')).text(), /登录收件箱/);
      assert.equal((await post('/setup', form)).status, 409);
      assert.equal((await post('/login', { password: losingPassword })).status, 401);
      assert.equal((await post('/login', { password: legacyPassword })).status, 401);
      assert.equal((await get('/api/messages', staleCookie)).status, 401);
    });
  }

  await t.test('服务启动、登录来源校验、匿名访问被挡住', async () => {
    const page = await get('/');
    assert.match(await page.text(), /登录收件箱/);
    assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    assert.match(page.headers.get('Content-Security-Policy'), /script-src 'nonce-[^']+' 'strict-dynamic'/);
    assert.equal((await get('/inbox.html')).status, 404);
    const docs = await get('/api-docs');
    assert.equal(docs.status, 200);
    assert.match(docs.headers.get('Content-Type'), /^text\/html\b/);
    const guide = await docs.text();
    assert.match(guide, /GET \/api\/v1\/mailboxes/);
    assert.ok(!guide.includes(agentKey));
    assert.equal((await get('/api/mailboxes')).status, 401);
    checkPrivate(await get('/api/messages'));
    assert.equal((await post('/login', { password }, '', 'https://other.example.org')).status, 403);
    assert.equal((await post('/login', { password: wrongPassword })).status, 401);
    session = await signIn();
    const inbox = await get('/', session);
    checkPrivate(inbox);
    assert.match(await inbox.text(), /按接收时间/);
    assert.deepEqual((await (await get('/api/mailboxes', session)).json()).items.map((entry) => [entry.address, entry.count]),
      [[boxes[0], 0], [boxes[1], 0], [boxes[2], 0]]);
  });

  await t.test('信封收件人、地址白名单、重复投递和纯文本正文', async () => {
    if (config.vars.MAIL_ACCEPT_ROUTED === 'false') {
      const rejected = await submit('unknown@example.com');
      assert.ok(!rejected.ok, `Unlisted recipient returned ${rejected.status}`);
      assert.match(await rejected.text(), /Recipient not configured/);
    }
    for (const [address, source] of [[boxes[0], raw], [boxes[0], raw], [boxes[1], raw], [boxes[2], raw], [boxes[2], htmlOnly]]) {
      const delivered = await submit(address, source);
      assert.equal(delivered.status, 200, await delivered.text());
    }
    const indexedIds = (await (await get('/api/messages?domain=example.com', session)).json()).items
      .concat((await (await get('/api/messages?domain=example.net', session)).json()).items).map((mail) => `messages/${mail.id}.eml`);
    assert.equal(indexedIds.length, 4);
    assert.deepEqual(kvKeys().sort(), indexedIds.sort());
    const query = new URLSearchParams({ address: boxes[0] });
    const archive = await get(`/api/messages?${query}`, session);
    checkPrivate(archive);
    const data = await archive.json();
    assert.equal(data.items.length, 1);
    item = data.items[0];
    assert.equal(item.address, boxes[0]);
    assert.equal(item.domain, 'example.com');
    assert.equal(item.subject, '投递确认');
    const com = (await (await get('/api/messages?domain=example.com', session)).json()).items;
    assert.deepEqual(com.map((value) => value.address).sort(), boxes.slice(0, 2));
    assert.notEqual(com[0].id, com[1].id);
    const net = (await (await get('/api/messages?domain=example.net', session)).json()).items;
    assert.equal(net.length, 2);
    assert.equal(net.find((mail) => mail.subject === '=?UTF-8?B?5oqV6YCS56Gu6K6k?='), undefined);
    const htmlMessage = net.find((mail) => mail.subject === 'Postal receipt');
    const detail = await (await get(`/api/messages/${htmlMessage.id}`, session)).json();
    assert.equal(detail.body, 'Stamped & sorted.');
  });

  await t.test('Agent 只读授权邮箱，可按收件地址和历史条件查询', async () => {
    const api = '/api/v1';
    const auth = { Authorization: `Bearer ${agentKey}` };
    const agent = (path) => get(api + path, '', auth);
    assert.equal((await get(`${api}/mailboxes`, session)).status, 401);
    assert.equal((await get(`${api}/mailboxes`, '', { Authorization: `Bearer ${wrongPassword}` })).status, 401);
    assert.equal((await get('/api/messages', '', auth)).status, 401);
    const directory = await agent('/mailboxes');
    assert.equal(directory.status, 200);
    checkPrivate(directory);
    assert.deepEqual((await directory.json()).items.map((box) => box.address), [boxes[0], boxes[2]]);
    assert.equal((await agent('/messages')).status, 400);
    const list = (address, extra = {}) => agent(`/messages?${new URLSearchParams({ address, ...extra })}`);
    assert.equal((await list(boxes[1])).status, 403);
    const { items: [privateMail] } = await (await get(`/api/messages?${new URLSearchParams({ address: boxes[1] })}`, session)).json();
    assert.equal((await agent(`/messages/${privateMail.id}`)).status, 404);
    assert.equal((await agent(`/messages/${item.id}/original`)).status, 404);
    assert.equal((await fetch(`${origin}${api}/messages/${item.id}`, { method: 'DELETE', headers: auth })).status, 405);
    const first = await (await list(boxes[2], { limit: '1' })).json();
    assert.equal(first.items.length, 1);
    assert.ok(first.next);
    const older = await (await list(boxes[2], { limit: '1', cursor: first.next })).json();
    assert.equal(older.items.length, 1);
    assert.equal(older.next, null);
    assert.notEqual(older.items[0].id, first.items[0].id);
    assert.equal((await list(boxes[0], { cursor: first.next })).status, 400);
    const filtered = await (await list(boxes[2], { from, subject: 'receipt', receivedAfter: '2000-01-01T00:00:00Z', receivedBefore: '2099-01-01T00:00:00Z' })).json();
    assert.equal(filtered.items.length, 1);
    const detail = await (await agent(`/messages/${filtered.items[0].id}`)).json();
    assert.equal(detail.address, boxes[2]);
    assert.equal(detail.body, 'Stamped & sorted.');
    assert.equal(detail.htmlText, 'Stamped & sorted.');
    const sameSubject = await (await list(boxes[2], { subject: '投递确认' })).json();
    assert.equal(sameSubject.items.length, 1);
    assert.notEqual(sameSubject.items[0].id, item.id);
  });

  await t.test('原件和附件只在登录后下载，禁止浏览器嗅探', async () => {
    const route = `/api/messages/${item.id}`;
    const resources = [route, `${route}/original`, `${route}/attachments/0`];
    for (const resource of resources) {
      assert.equal((await get(resource)).status, 401);
      assert.equal((await get(resource, session, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
    }
    const detail = await (await get(route, session)).json();
    assert.equal(detail.body, 'Confirmed delivery. Keep this reference: 8102.');
    assert.deepEqual(detail.attachments, [{ name: 'notice.txt', size: 14 }]);
    for (const resource of resources.slice(1)) {
      const file = await get(resource, session);
      assert.equal(file.status, 200);
      assert.equal(file.headers.get('Content-Type'), 'application/octet-stream');
      assert.match(file.headers.get('Content-Disposition'), /^attachment;/);
      checkPrivate(file);
      assert.equal(await file.text(), resource.endsWith('original') ? raw : 'private notice');
    }
    assert.equal((await get(`${route}/attachments/1`, session)).status, 404);
    const largeRaw = `From: Large Sender <${from}>\r\nTo: visible@example.org\r\nSubject: deferred-preview\r\nMessage-ID: <large-preview@example.org>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="large"\r\n\r\n--large\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nLarge delivery preview.\r\n\r\n--large\r\nContent-Type: application/octet-stream; name="large.bin"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="large.bin"\r\n\r\n${'YQ==\r\n'.repeat(18_000)}--large--\r\n`;
    assert.ok(Buffer.byteLength(largeRaw) > 64 * 1024);
    assert.equal((await submit(boxes[2], largeRaw)).status, 200);
    const { items: [large] } = await (await get('/api/messages?address=ops@example.net', session)).json();
    const deferred = await (await get(`/api/messages/${large.id}`, session)).json();
    assert.equal(deferred.deferred, true);
    assert.equal(deferred.body, '');
    const full = await get(`/api/messages/${large.id}/preview`, session);
    assert.equal(full.status, 200);
    const largeDetail = await full.json();
    assert.equal(largeDetail.body, 'Large delivery preview.');
    assert.deepEqual(largeDetail.attachments, [{ name: 'large.bin', size: 18_000 }]);
  });

  await t.test('手动删除后清单和下载均不可再访问', async () => {
    const { items } = await (await get('/api/messages?domain=example.net', session)).json();
    const message = items.find((entry) => entry.subject === '投递确认');
    assert.ok(message);
    const originalKey = `messages/${message.id}.eml`;
    assert.ok(kvKeys().includes(originalKey));
    const route = `/api/messages/${message.id}`;
    assert.equal((await fetch(`${origin}${route}`, { method: 'DELETE', headers: { Cookie: session } })).status, 403);
    assert.equal((await fetch(`${origin}${route}`, { method: 'DELETE', headers: { Origin: origin, Cookie: session,
      'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await fetch(`${origin}${route}`, { method: 'DELETE', headers: { Origin: origin } })).status, 401);
    const deleted = await fetch(`${origin}${route}`, { method: 'DELETE', headers: { Origin: origin, Cookie: session } });
    assert.equal(deleted.status, 204, await deleted.text());
    checkPrivate(deleted);
    assert.equal((await get(route, session)).status, 404);
    assert.equal((await get(`${route}/original`, session)).status, 404);
    assert.ok(!kvKeys().includes(originalKey), 'KV still contains deleted original');
    const result = await (await get('/api/messages?domain=example.net', session)).json();
    assert.deepEqual(result.items.map((entry) => entry.id), items.filter((entry) => entry.id !== message.id).map((entry) => entry.id));
    assert.equal((await (await get('/api/mailboxes', session)).json()).items.find((box) => box.address === boxes[2]).count, 2);
    const redelivery = await submit(boxes[2], raw);
    assert.equal(redelivery.status, 200, await redelivery.text());
    const { items: updated } = await (await get('/api/messages?domain=example.net', session)).json();
    assert.equal(updated.length, result.items.length + 1);
    const replacement = updated.find((entry) => entry.subject === message.subject);
    assert.ok(replacement);
    assert.notEqual(replacement.id, message.id);
    assert.equal((await fetch(`${origin}${route}`, { method: 'DELETE', headers: { Origin: origin, Cookie: session } })).status, 204);
    assert.ok(kvKeys().includes(`messages/${replacement.id}.eml`));
  });

  await t.test('注销和过期后无法复用原会话', async () => {
    assert.equal((await post('/logout', {}, session, 'https://other.example.org')).status, 403);
    assert.equal((await get('/api/messages', session)).status, 200);
    const logout = await post('/logout', {}, session);
    assert.equal(logout.status, 303);
    assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0/);
    for (const route of ['/api/mailboxes', `/api/messages/${item.id}`, `/api/messages/${item.id}/original`]) {
      assert.equal((await get(route, session)).status, 401);
    }
    const expiring = await signIn();
    execute('UPDATE sessions SET expires_ms = 0');
    assert.equal((await get('/api/messages', expiring)).status, 401);
  });

  if (process.env.MAIL_TEST_BROWSER) {
    await t.test('桌面与手机的实际表单、筛选、正文及返回', async () => {
      const { chromium } = await import('playwright-core');
      const browser = await chromium.launch({ channel: process.env.MAIL_TEST_BROWSER, args: ['--disable-background-networking'] });
      t.after(() => browser.close());
      const artifacts = path.resolve('artifacts');
      await mkdir(artifacts, { recursive: true });
      for (const [width, height, name] of [[1440, 900, 'desktop'], [390, 844, 'mobile']]) {
        const context = await browser.newContext({ viewport: { width, height } });
        try {
          const page = await context.newPage();
          const errors = [];
          page.on('pageerror', (error) => errors.push(error.message));
          page.on('console', (message) => { if (message.type() === 'error' && message.text().includes('Content Security Policy')) errors.push(message.text()); });
          await page.goto(origin);
          await page.getByRole('link', { name: 'API 文档' }).click();
          await page.getByRole('heading', { name: 'API 文档' }).waitFor();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
          await page.getByRole('link', { name: '返回收件箱' }).click();
          await page.getByLabel('收件箱密码').fill(password);
          await page.getByRole('button', { name: '登录', exact: true }).click();
          await page.getByRole('heading', { name: '全部邮件' }).waitFor();
          if (width < 1024) await page.getByText('筛选邮箱', { exact: true }).click();
          await page.getByRole('button', { name: `${boxes[0]} 1` }).click();
          await page.getByRole('button', { name: /投递确认/ }).click();
          await page.getByText('实际投递到', { exact: true }).waitFor();
          assert.equal(await page.locator('.delivery-tag strong').textContent(), boxes[0]);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
          await page.getByRole('button', { name: '删除邮件' }).click();
          const dialog = page.getByRole('dialog', { name: '删除这封邮件？' });
          await dialog.waitFor({ state: 'visible' });
          assert.equal(await page.evaluate(() => document.activeElement.textContent), '取消');
          assert.equal(await dialog.locator('#delete-subject').textContent(), '投递确认');
          const bounds = await dialog.boundingBox();
          assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
          if (width < 600) assert.ok(Math.abs(bounds.y + bounds.height - height) <= 1);
          else assert.ok(Math.abs(bounds.y + bounds.height / 2 - height / 2) <= 1);
          await page.screenshot({ path: path.join(artifacts, `delete-${name}.png`) });
          await dialog.getByRole('button', { name: '取消' }).click();
          await dialog.waitFor({ state: 'hidden' });
          await page.getByRole('button', { name: '删除邮件' }).waitFor();
          assert.deepEqual(errors, []);
          await page.screenshot({ path: path.join(artifacts, `${name}.png`), fullPage: true });
          if (width < 1024) {
            await page.getByRole('button', { name: '删除邮件' }).click();
            await dialog.getByRole('button', { name: '确认删除' }).click();
            await dialog.waitFor({ state: 'hidden' });
            await page.getByText('这个范围还没有收到邮件。', { exact: true }).waitFor();
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
          }
          await page.getByRole('button', { name: '退出', exact: true }).click();
          await page.getByRole('heading', { name: '登录收件箱' }).waitFor();
        } finally {
          await context.close();
        }
      }
    });
  }
  if (config.vars.MAIL_ACCEPT_ROUTED === 'true') {
    await t.test('接收未列入名单的路由邮件，并按实际收件地址归档', async () => {
      const address = 'new+route@example.com';
      const delivered = await submit(address);
      assert.equal(delivered.status, 200, await delivered.text());
      const cookie = await signIn();
      const archive = await get(`/api/messages?${new URLSearchParams({ address })}`, cookie);
      assert.equal(archive.status, 200);
      const { items } = await archive.json();
      assert.deepEqual(items.map((mail) => [mail.address, mail.subject]), [[address, '投递确认']]);
      const agent = await get(`/api/v1/messages?${new URLSearchParams({ address })}`, '', { Authorization: `Bearer ${agentKey}` });
      assert.equal(agent.status, 403);
    });
  }
});

await mkdir('.wrangler', { recursive: true });
