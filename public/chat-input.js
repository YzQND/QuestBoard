import { tr } from './i18n.js';
import { $, esc, state as s, icon, report, ticketNo } from './ui.js';
import { readImage } from './ticket.js';
import { toolButton } from './chat-view.js';

const preferences = project => 'qbChatSettings.' + project;
const choose = (el, items, value) => {
  el.replaceChildren(...items.map(item => new Option(item.name, item.id, false, item.id === value)));
  el.hidden = !items.length;
};

export function composer(ctx, request, send, stop) {
  const field = $('#chat-text');
  const box = $('.chat-composer');
  const files = $('#chat-files');
  const chips = $('#chat-attachments');
  const picker = $('#chat-picker');
  const provider = $('#chat-provider');
  const model = $('#chat-model');
  const effort = $('#chat-effort');
  const pure = $('#chat-pure');
  const button = $('#chat-send');
  const warning = $('#chat-warning');
  let chat, items = [], catalog, loading, busy, reading = 0, current = 0;

  function update() {
    const running = chat?.running;
    field.style.height = 'auto';
    field.style.height = Math.min(210, field.scrollHeight) + 'px';
    button.disabled = busy || (!running && (loading || !catalog || reading || !field.value.trim()));
    button.title = running ? tr('停止生成', 'Stop generating') : tr('发送', 'Send');
    button.setAttribute('aria-label', button.title);
    button.innerHTML = icon(running ? 'Square' : 'ArrowUp', 19);
    button.classList.toggle('stopping', !!running);
    model.disabled = effort.disabled = loading || !!running || busy;
    pure.disabled = busy || !!running || reading > 0;
    provider.disabled = !!chat?.id || busy;
    provider.title = chat?.id ? tr('新建对话可切换平台', 'Start a new chat to switch providers') : tr('对话平台', 'Chat provider');
  }

  function levels(preferred) {
    const entry = catalog.models.find(item => item.id === model.value);
    const def = model.value === catalog.defaultModel ? catalog.defaultEffort : entry?.defaultEffort;
    choose(effort, entry?.efforts ?? [], preferred || def);
  }

  async function models(pref = {}) {
    const seq = ++current;
    loading = true;
    warning.hidden = true;
    catalog = undefined;
    choose(model, [{ id: '', name: tr('读取模型…', 'Loading…') }]);
    effort.hidden = true;
    update();
    try {
      const result = await request('catalog', { provider: provider.value });
      if (seq !== current) return;
      catalog = result;
      const list = catalog.defaultModel ? catalog.models :
        [{ id: '', name: tr('平台默认', 'Provider default') }, ...catalog.models];
      choose(model, list, pref.model || catalog.defaultModel);
      levels(pref.effort);
    } catch (err) {
      if (seq !== current) return;
      model.hidden = true;
      warning.hidden = false;
      warning.innerHTML = esc(err.message) + ` <button class="link" data-chat="reload">${tr('重新连接', 'Reconnect')}</button>`;
    } finally {
      if (seq === current) { loading = false; update(); }
    }
  }

  function draw() {
    chips.innerHTML = items.map((item, i) => `<button data-chat="remove" data-id="${i}" title="${esc(item.name)}">
      ${item.src ? `<img src="${item.src}" alt="">` : icon(item.glyph || 'FileText', 15)}
      <span>${esc(item.name)}</span>${icon('X', 14)}</button>`).join('');
  }

  function reset(thread, clear = true) {
    chat = thread;
    pure.setAttribute('aria-checked', String(!!thread.pure));
    if (clear) {
      items = [];
      draw();
      picker.hidden = true;
      field.value = '';
      const pref = thread.id ? thread : JSON.parse(localStorage.getItem(preferences(ctx.project)) || '{}');
      choose(provider, ctx.providers, pref.provider);
      if (thread.id && !provider.value) {
        provider.add(new Option(thread.provider, thread.provider, true, true));
        provider.hidden = false;
      }
      if (provider.value) models(pref);
      else {
        model.hidden = effort.hidden = true;
        warning.hidden = false;
        warning.textContent = tr('没有可用的对话平台', 'No chat provider available');
      }
    }
    update();
  }

  async function attach(list) {
    const owner = chat.id;
    reading++;
    update();
    try {
      const extra = await Promise.all([...list].map(async f => {
        if (f.type.startsWith('image/')) return { kind: 'image', ...await readImage(f) };
        if (f.size > 8 * 1024 * 1024) throw new Error(tr('每个附件不能超过 8 MiB', 'Each file may be up to 8 MiB.'));
        return { kind: 'file', name: f.name, data: new Uint8Array(await f.arrayBuffer()).toBase64() };
      }));
      if (chat.id !== owner || !box.isConnected) return;
      if ([...items, ...extra].filter(f => f.src).length > 6) throw new Error(tr('最多 6 张图片', 'Up to six images.'));
      items.push(...extra);
      draw();
      field.focus();
    } finally {
      reading--;
      update();
    }
  }

  async function pick(kind, path = '') {
    const project = kind === 'path';
    const entries = project && ctx.cwd ? await request('files', { path }) : [];
    const rows = project ? entries.map(f => ({ ...f, label: f.path.split('/').at(-1) })) :
      s.tickets.map(t => ({ ticket: t.id, label: ticketNo(t.id) + ' · ' + t.title }));
    const name = project ? tr('工程文件', 'Project files') : tr('引用需求', 'Reference ticket');
    picker.hidden = false;
    picker.innerHTML = `<div class="chat-picker-top">
      ${path ? toolButton('parent', 'ArrowLeft', tr('上级目录', 'Parent directory')) : ''}
      <b>${esc(path || name)}</b><input type="search" placeholder="${tr('搜索', 'Search')}">
      ${toolButton('dismiss', 'X', tr('关闭', 'Close'))}
      </div><div class="chat-picker-items"></div>`;
    const search = picker.querySelector('input');
    const list = picker.lastElementChild;
    function filter() {
      const q = search.value.toLowerCase();
      const matches = rows.filter(r => r.label.toLowerCase().includes(q)).slice(0, 100);
      list.innerHTML = matches.map((r, i) =>
        `<div><button data-pick="${i}">${icon(r.dir ? 'Folder' : project ? 'FileText' : 'Hash')}<span>${esc(r.label)}</span></button>
        ${r.dir ? `<button class="link" data-folder="${i}">${tr('引用目录', 'Reference folder')}</button>` : ''}</div>`).join('') ||
        `<p>${project && !ctx.cwd ? tr('请先在执行设置中绑定工程', 'Connect a project folder in execution settings first') : tr('没有匹配项', 'No matches')}</p>`;
      list.onclick = e => {
        const btn = e.target.closest('button');
        if (!btn) return;
        const row = matches[btn.dataset.pick ?? btn.dataset.folder];
        if (row.dir && !btn.hasAttribute('data-folder')) return pick(kind, row.path).catch(report);
        const value = row.path || row.ticket;
        if (!items.some(f => f.kind === kind && f.value === value)) {
          items.push({ kind, value, name: row.path || row.label, glyph: row.dir ? 'Folder' : project ? 'AtSign' : 'Hash' });
        }
        picker.hidden = true;
        draw();
        field.focus();
      };
    }
    if (path) picker.querySelector('[data-chat=parent]').onclick = () => pick(kind, path.split('/').slice(0, -1).join('/')).catch(report);
    picker.querySelector('[data-chat=dismiss]').onclick = () => { picker.hidden = true; field.focus(); };
    search.oninput = filter;
    search.onkeydown = event => {
      if (event.key === 'Escape') { picker.hidden = true; field.focus(); }
      if (event.key === 'Enter') list.querySelector('button')?.click();
    };
    filter();
    search.focus();
  }

  async function submit(retry) {
    if (busy) return;
    if (chat.running) return stop();
    if (!retry && button.disabled) return;
    const pref = { provider: provider.value, model: model.value, effort: effort.value };
    const refs = kind => items.filter(f => f.kind === kind);
    busy = true;
    update();
    try {
      await send({ ...pref, pure: !!chat.pure, prompt: field.value, retry,
        images: refs('image').map(f => ({ name: f.name, data: f.src.split(',')[1] })),
        files: refs('file').map(({ name, data }) => ({ name, data })),
        paths: refs('path').map(f => f.value), tickets: refs('ticket').map(f => f.value) });
      localStorage.setItem(preferences(ctx.project), JSON.stringify(pref));
      if (!retry) {
        field.value = '';
        items = [];
        draw();
      }
      field.focus();
    } finally {
      busy = false;
      update();
    }
  }

  provider.onchange = () => models();
  model.onchange = () => levels();
  field.oninput = update;
  field.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!chat.running) submit().catch(report);
    }
    if (['@', '#'].includes(e.key) && /(^|\s)$/.test(field.value.slice(0, field.selectionStart))) {
      e.preventDefault();
      pick(e.key === '@' ? 'path' : 'ticket').catch(report);
    }
  };
  files.onchange = () => {
    attach(files.files).catch(report);
    files.value = '';
  };
  box.onpaste = e => {
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    attach(e.clipboardData.files).catch(report);
  };
  box.ondragover = e => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    box.classList.add('drag');
  };
  box.ondragleave = e => { if (!box.contains(e.relatedTarget)) box.classList.remove('drag'); };
  box.ondrop = e => {
    e.preventDefault();
    box.classList.remove('drag');
    attach(e.dataTransfer.files).catch(report);
  };
  return {
    reset, submit, pick, reload: () => models(chat), attach: () => files.click(),
    remove(index) { items.splice(index, 1); draw(); },
    start(value) { field.value = value; field.focus(); update(); },
  };
}
