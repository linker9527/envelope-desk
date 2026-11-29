const grab = (id) => document.getElementById(id);

const password = grab('password');
if (password) {
  const toggle = grab('toggle-password');
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    toggle.textContent = show ? '隐藏密码' : '显示密码';
  });
}

const confirmation = grab('password-confirmation');
if (confirmation) {
  for (const input of [password, confirmation]) {
    input.addEventListener('input', () => {
      confirmation.setCustomValidity('');
      confirmation.removeAttribute('aria-invalid');
    });
  }
  confirmation.form.addEventListener('submit', (event) => {
    if (password.value === confirmation.value) return;
    event.preventDefault();
    confirmation.setCustomValidity('两次输入的密码不一致。');
    confirmation.setAttribute('aria-invalid', 'true');
    confirmation.reportValidity();
  });
  const error = grab('login-status');
  if (error.textContent.trim()) error.focus();
}

const desk = grab('desk');
if (desk) {
  const directory = grab('mailboxes');
  const filters = grab('filters');
  const queueTitle = grab('queue-title');
  const queueState = grab('queue-state');
  const list = grab('message-list');
  const nextButton = grab('next');
  const refresh = grab('refresh');
  const readerState = grab('reader-state');
  const article = grab('message');
  const back = grab('back');
  const deleteDialog = grab('delete-dialog');
  const deleteForm = grab('delete-form');
  const deleteStatus = grab('delete-status');
  const confirmDelete = grab('confirm-delete');
  const narrow = matchMedia('(max-width: 1023px)');
  const exactTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
  const listTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const counts = new Intl.NumberFormat('zh-CN');
  const all = { kind: 'all', value: '', title: '全部邮件' };
  let scope = all;
  let mailboxes = [];
  let cursor = null;
  let selected = null;
  let reloadJob;
  let readJob;
  let deleteTarget = null;
  let deleting = false;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function timeNode(received, brief = false) {
    const time = element('time', '', (brief ? listTime : exactTime).format(received));
    time.dateTime = new Date(received).toISOString();
    if (brief) time.title = exactTime.format(received);
    return time;
  }

  function status(node, text, failed = false) {
    node.textContent = text;
    node.dataset.error = String(failed);
  }

  async function api(path, signal) {
    const response = await fetch(path, { cache: 'no-store', signal });
    if (response.status === 401) {
      location.replace('/');
      throw new Error('Session ended');
    }
    if (!response.ok) throw new Error(`Request failed: ${response.status}`);
    return response.json();
  }

  const scopedBoxes = () => mailboxes.filter((box) => scope.kind === 'all' || box[scope.kind] === scope.value);
  const total = (boxes) => boxes.reduce((sum, box) => sum + box.count, 0);

  function filterButton(filter, count, className = '') {
    const button = element('button', `scope ${className}`);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(scope.kind === filter.kind && scope.value === filter.value));
    button.append(element('span', 'scope-name', filter.title), element('span', 'scope-count', counts.format(count)));
    button.addEventListener('click', () => applyFilter(filter));
    return button;
  }

  function drawFilters() {
    const nodes = [filterButton(all, total(mailboxes), 'mail-all')];
    const domains = Map.groupBy ? Map.groupBy(mailboxes, (box) => box.domain) : new Map();
    if (!Map.groupBy) {
      for (const box of mailboxes) {
        if (!domains.has(box.domain)) domains.set(box.domain, []);
        domains.get(box.domain).push(box);
      }
    }
    for (const [domain, boxes] of domains) {
      const group = element('div', 'domain-section');
      group.append(filterButton({ kind: 'domain', value: domain, title: domain }, total(boxes)));
      const addresses = element('ul');
      for (const box of boxes) {
        const row = element('li');
        row.append(filterButton({ kind: 'address', value: box.address, title: box.address }, box.count));
        addresses.append(row);
      }
      group.append(addresses);
      nodes.push(group);
    }
    directory.replaceChildren(...nodes);
    grab('mail-count').textContent = `${counts.format(total(scopedBoxes()))} 封邮件`;
  }

  function applyFilter(filter) {
    scope = filter;
    queueTitle.textContent = scope.title;
    queueTitle.classList.toggle('address-title', scope.kind !== 'all');
    grab('scope-label').textContent = scope.title;
    drawFilters();
    if (narrow.matches) filters.open = false;
    returnToList(false);
    queueTitle.focus();
    void loadList();
  }

  function messageRow(mail) {
    const item = element('li');
    const button = element('button', 'mail-row');
    button.type = 'button';
    button.dataset.id = mail.id;
    button.setAttribute('aria-pressed', String(mail.id === selected));
    const byline = element('span', 'row-meta');
    byline.append(element('span', 'row-sender', mail.headerFrom || mail.sender || '系统邮件'), timeNode(mail.received, true));
    button.append(byline, element('span', 'row-subject', mail.subject || '（无主题）'));
    if (mail.snippet) button.append(element('span', 'row-snippet', mail.snippet));
    button.append(element('span', 'row-address', mail.address));
    button.addEventListener('click', () => void openMail(mail.id));
    item.append(button);
    return item;
  }

  async function loadList(append = false) {
    if (append && !cursor) return;
    reloadJob?.abort();
    const job = new AbortController();
    reloadJob = job;
    const params = new URLSearchParams();
    if (scope.kind !== 'all') params.set(scope.kind, scope.value);
    if (append) params.set('before', cursor);
    const directoryRequest = append ? Promise.resolve(null) : api('/api/mailboxes', job.signal);
    if (!append) {
      list.replaceChildren();
      nextButton.hidden = true;
      cursor = null;
    }
    const nextHadFocus = append && document.activeElement === nextButton;
    status(queueState, append ? '正在读取更早的邮件…' : '正在读取邮件…');
    const url = `/api/messages${params.size ? `?${params}` : ''}`;
    refresh.disabled = true;
    nextButton.disabled = true;
    try {
      const [data, directoryData] = await Promise.all([api(url, job.signal), directoryRequest]);
      if (job.signal.aborted) return;
      if (directoryData) {
        mailboxes = directoryData.items;
        drawFilters();
      }
      const rows = data.items.map(messageRow);
      list.append(...rows);
      cursor = data.next;
      nextButton.hidden = !cursor;
      if (nextHadFocus && rows.length) rows[0].querySelector('button').focus();
      status(queueState, list.childElementCount ? '' : (scope.kind === 'all' ? '还没有收到邮件。' : '这个范围还没有收到邮件。'));
    } catch {
      if (!job.signal.aborted) status(queueState, '邮件清单读取失败，请刷新重试。', true);
    } finally {
      if (reloadJob === job) {
        refresh.disabled = false;
        nextButton.disabled = false;
      }
    }
  }

  function markRow() {
    for (const row of list.querySelectorAll('.mail-row')) row.setAttribute('aria-pressed', String(row.dataset.id === selected));
  }

  function downloadLink(id, path, label, size) {
    const link = element('a', 'button', label);
    link.href = `/api/messages/${id}/${path}`;
    const number = size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MiB` :
      size >= 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${size} B`;
    link.append(element('span', 'attachment-size', number));
    return link;
  }

  async function previewMail(id) {
    status(readerState, '正在读取邮件原件…');
    try {
      const response = await fetch(`/api/messages/${id}/preview`, { cache: 'no-store' });
      if (response.status === 401) {
        location.replace('/');
        return;
      }
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '读取失败');
      if (selected !== id) return;
      status(readerState, '');
      drawMessage(result);
    } catch (cause) {
      if (selected === id) status(readerState, cause.message.includes('失败') ? cause.message : '正文读取失败，请稍后重试。', true);
    }
  }

  function openDeleteDialog(mail) {
    deleteTarget = mail.id;
    grab('delete-subject').textContent = mail.subject || '（无主题）';
    status(deleteStatus, '');
    confirmDelete.setAttribute('aria-disabled', 'false');
    deleteDialog.returnValue = '';
    deleteDialog.showModal();
  }

  function drawMessage(mail) {
    const tag = element('div', 'delivery-tag');
    const recipient = element('div');
    recipient.append(element('span', '', '实际投递到'), element('strong', '', mail.address));
    const domain = element('div');
    domain.append(element('span', '', '收件域名'), element('div', 'delivery-domain', mail.domain));
    tag.append(recipient, domain);

    const title = element('h2', '', mail.subject || '（无主题）');
    title.tabIndex = -1;
    const heading = element('div', 'message-heading');
    heading.append(title);
    const remove = element('button', 'button', '删除邮件');
    remove.type = 'button';
    remove.addEventListener('click', () => openDeleteDialog(mail));
    heading.append(remove);
    const meta = element('dl', 'message-meta');
    for (const [label, value] of [
      ['邮件署名', mail.headerFrom || '未提供'],
      ['投递发件人', mail.sender || '空信封发件人'],
      ['接收时间', timeNode(mail.received)],
    ]) {
      const field = element('dd');
      field.append(value);
      meta.append(element('dt', '', label), field);
    }

    const content = element('div', 'mail-content');
    content.append(element('p', 'reading-copy', mail.body || (mail.bodyState === 'raw-only' ? '这封邮件无法直接显示预览。' : '这封邮件没有可显示的文本正文。')));
    if (mail.bodyState === 'clipped') content.append(element('p', 'body-note', '正文过长，此处只显示开头。'));
    const downloads = element('div', 'downloads');
    downloads.append(downloadLink(mail.id, 'original', '下载原件', mail.rawSize));
    mail.attachments.forEach((file, index) => downloads.append(downloadLink(mail.id, `attachments/${index}`, file.name, file.size)));
    const parts = [tag, heading, meta];
    if (mail.deferred) {
      const note = element('p', 'body-note', '大邮件先保存原件，正文和附件在你打开邮件时读取。');
      const preview = element('button', 'button preview-button', '读取正文和附件');
      preview.type = 'button';
      preview.addEventListener('click', () => void previewMail(mail.id));
      parts.push(note, preview);
    } else if (mail.bodyState === 'raw-only' && !mail.body) {
      parts.push(element('p', 'body-note', '无法解析正文；仍可下载邮件原件。'));
    } else {
      parts.push(content);
    }
    article.replaceChildren(...parts, downloads);
    article.hidden = false;
    title.focus({ preventScroll: true });
  }

  async function openMail(id) {
    readJob?.abort();
    const job = new AbortController();
    readJob = job;
    selected = id;
    markRow();
    desk.dataset.screen = 'reader';
    article.hidden = true;
    article.replaceChildren();
    status(readerState, '正在读取正文…');
    if (narrow.matches) {
      back.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    } else {
      article.closest('.reader').scrollTop = 0;
    }
    try {
      const mail = await api(`/api/messages/${id}`, job.signal);
      if (job.signal.aborted) return;
      status(readerState, '');
      drawMessage(mail);
    } catch {
      if (!job.signal.aborted) status(readerState, '正文读取失败，请返回清单后重试。', true);
    }
  }

  function returnToList(restoreFocus = true) {
    readJob?.abort();
    const activeRow = [...list.querySelectorAll('.mail-row')].find((row) => row.dataset.id === selected);
    selected = null;
    markRow();
    article.replaceChildren();
    article.hidden = true;
    desk.dataset.screen = 'list';
    status(readerState, '选择一封邮件阅读。');
    if (restoreFocus) (activeRow || queueTitle).focus();
  }

  function adaptFilters() {
    filters.open = !narrow.matches;
  }

  adaptFilters();
  narrow.addEventListener('change', adaptFilters);
  refresh.addEventListener('click', () => {
    if (selected) void openMail(selected);
    void loadList();
  });
  nextButton.addEventListener('click', () => void loadList(true));
  back.addEventListener('click', () => returnToList());
  deleteForm.addEventListener('submit', async (event) => {
    if (event.submitter?.value !== 'delete') return;
    event.preventDefault();
    if (deleting || !deleteTarget) return;
    deleting = true;
    confirmDelete.setAttribute('aria-disabled', 'true');
    status(deleteStatus, '正在删除邮件和原件…');
    try {
      const target = deleteTarget;
      const response = await fetch(`/api/messages/${target}`, {
        method: 'DELETE', cache: 'no-store', headers: { 'X-Mail-Action': 'delete' },
      });
      if (response.status === 401) {
        location.replace('/');
        return;
      }
      const result = response.status === 204 ? null : await response.json();
      if (!response.ok) throw new Error(result?.error || '删除失败，请稍后重试。');
      const removed = target;
      deleteTarget = null;
      if (deleteDialog.open) deleteDialog.close('deleted');
      if (selected === removed) {
        readJob?.abort();
        const active = [...list.querySelectorAll('.mail-row')].find((row) => row.dataset.id === removed);
        active?.remove();
        selected = null;
        article.replaceChildren();
        article.hidden = true;
        desk.dataset.screen = 'list';
        status(readerState, '邮件已删除。');
      }
      await loadList();
      await api('/api/mailboxes').then((result) => { mailboxes = result.items; drawFilters(); });
      if (selected === null) (list.querySelector('.mail-row button') || queueTitle).focus();
    } catch (cause) {
      status(deleteStatus, cause.message || '删除未完成，请稍后重试。', true);
      confirmDelete.setAttribute('aria-disabled', 'false');
    } finally {
      deleting = false;
    }
  });
  deleteDialog.addEventListener('cancel', (event) => {
    if (deleting) {
      event.preventDefault();
      status(deleteStatus, '删除正在处理中，请稍候。');
    }
  });
  deleteDialog.addEventListener('close', () => {
    if (deleteDialog.returnValue !== 'deleted') deleteTarget = null;
    deleteDialog.returnValue = '';
  });
  window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
  void loadList();
}
