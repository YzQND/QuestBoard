import { tr, message } from './i18n.js';
import { $, state as s, icon, esc, panel, show, report, toast, copy, centerRequest, ticketNo } from './ui.js';
import { editor } from './ticket.js';
import { composer } from './chat-input.js';
import {
  loadMarkdown, layout, historyList, welcome, exchange, progress, renderMarkdown, published, draftCards, starters,
} from './chat-view.js';

const root = $('#chat');
let view;
const narrow = matchMedia('(max-width: 800px)');
narrow.addEventListener('change', () => root.classList.toggle('chat-collapsed', narrow.matches));

export function closeChat() {
  if (root.hidden) return;
  view?.stream?.abort();
  view = undefined;
  root.hidden = true;
  root.replaceChildren();
  root.onclick = null;
  $('#chat-toggle').setAttribute('aria-pressed', 'false');
  $('#tickets').hidden = false;
}

export function syncChat() {
  if (!view) return;
  view.syncContext?.().catch(report);
  for (const el of root.querySelectorAll('[data-published]')) {
    const turn = view.thread.turns.find(t => t.id === Number(el.dataset.published));
    el.innerHTML = published(turn.tickets, turn.cards);
  }
}

async function watch(body, signal, receive) {
  const response = await fetch('/api/center/chat/stream', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-QuestBoard-Control': '1' },
    body: JSON.stringify(body), signal,
  });
  if (!response.ok) throw new Error(message((await response.json()).error));
  let part = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (part + chunk).split('\n');
    part = lines.pop();
    for (const line of lines) receive(JSON.parse(line));
  }
}

export async function openChat(refresh, requested, target) {
  closeChat();
  const project = s.project;
  const request = (action, data) => centerRequest('/chat/' + action, { project, ...data });
  const session = view = { thread: { turns: [] } };
  const key = 'qbChat.' + project;
  const pureKey = 'qbChatPure.' + project;
  root.hidden = false;
  $('#tickets').hidden = true;
  $('#chat-toggle').setAttribute('aria-pressed', 'true');
  root.className = narrow.matches ? 'chat-collapsed' : '';
  root.innerHTML = layout();
  const log = $('#chat-log');
  const scroll = $('#chat-scroll');
  const search = $('.chat-search input');
  const list = $('#chat-list');
  const manage = $('.chat-top [data-chat=manage]');
  const current = () => session === view;
  let archives = false, version = 0;
  const [ctx] = await Promise.all([request('context'), loadMarkdown()]);
  if (!current()) return;

  const input = composer(ctx, request, async data => {
    const from = session.thread;
    const sent = await request('send', { ...data, id: from.id, draftVersion: from.draftVersion, actor: s.user });
    if (current() && from === session.thread) await select(sent.id, 0, false);
  }, () => request('stop', { id: session.thread.id, turn: session.thread.running }));

  function contextInfo() {
    $('#chat-count').textContent = tr('上下文', 'Context') + ' · ' + (ctx.auto.length + ctx.paths.length);
    $('#chat-root').textContent = ctx.cwd?.split(/[\\/]/).at(-1) || tr('未绑定工程', 'No project folder');
    $('#chat-root').title = ctx.cwd;
    const access = $('#chat-access');
    $('#chat-commit').hidden = !ctx.isolated;
    if (access.dataset.scope === ctx.access) return;
    access.dataset.scope = ctx.access;
    access.textContent = ctx.access === 'local' ? tr('独立对话目录', 'Separate chat folder')
      : ctx.access === 'docs' ? tr('主工程可读，仅 docs/ 可写', 'Read main project · Write only to docs/')
      : tr('主工程可读写 · 同时仅一个对话直接编辑', 'Main project · One chat can edit directly at a time');
  }

  const previews = new Map();

  async function historyRows() {
    const term = search.value;
    const rows = await request('list', { search: term });
    if (term !== search.value || !current()) return;
    $('[data-chat=archives] span').textContent = archives ? tr('返回全部对话', 'Back to chats') : tr('已归档', 'Archived');
    list.innerHTML = historyList(rows.filter(row => !!row.archived === archives), session.thread.id);
    return rows;
  }

  function render(thread, target) {
    const provider = ctx.providers.find(p => p.id === thread.provider)?.name || thread.provider;
    $('#chat-title').textContent = thread.title || tr('聊聊需求', 'Discuss ideas');
    $('[data-chat=context]').hidden = !!thread.pure;
    manage.hidden = !thread.id;
    manage.disabled = !!thread.running;
    const latest = thread.turns.findLast(t => t.cards.length);
    log.innerHTML = thread.turns.map(turn => exchange(turn, provider, {
      running: turn.id === thread.running, last: turn === thread.turns.at(-1),
      latest: !thread.running && turn === latest,
    })).join('') || welcome(thread.pure);
    for (const [i, node] of log.querySelectorAll('.chat-markdown').entries()) renderMarkdown(node, thread.turns[i].answer);
    for (const image of log.querySelectorAll('img[data-image]')) {
      const id = Number(image.dataset.image);
      if (!previews.has(id)) previews.set(id, request('image', { id: thread.id, image: id, preview: true }));
      previews.get(id).then(({ url }) => { image.src = url; }).catch(report);
    }
    const focus = target && log.querySelector(`[data-turn="${target}"]`);
    if (focus) {
      focus.querySelector('.chat-outcome').scrollIntoView({ block: 'nearest' });
      focus.classList.add('chat-highlight');
    } else scroll.scrollTop = scroll.scrollHeight;
  }

  async function stream(thread) {
    const control = session.stream = new AbortController();
    const turn = thread.turns.at(-1);
    const el = log.lastElementChild;
    const steps = el.querySelector('.chat-steps');
    const answer = el.querySelector('.chat-markdown');
    const outcome = el.querySelector('.chat-outcome');
    let frame;
    function draw() {
      frame = 0;
      const atBottom = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 90;
      steps.innerHTML = progress(turn.steps, true);
      renderMarkdown(answer, turn.answer);
      if (atBottom) scroll.scrollTop = scroll.scrollHeight;
    }
    try {
      await watch({ project, id: thread.id, turn: turn.id }, control.signal, ({ kind, value }) => {
        if (kind === 'snapshot') {
          turn.steps = value.steps;
          turn.answer = value.answer;
          if (value.cards) outcome.innerHTML = draftCards({ ...turn, ...value.cards }, false);
        }
        if (kind === 'delta') turn.answer += value;
        if (kind === 'message') turn.answer = value;
        if (kind === 'tool' || kind === 'status') {
          if (turn.answer) turn.steps.push(turn.answer);
          turn.steps.push(value);
          turn.answer = '';
        }
        if (kind === 'cards') outcome.innerHTML = draftCards({ ...turn, ...value }, false);
        frame ||= requestAnimationFrame(draw);
      });
      if (!control.signal.aborted) {
        await refresh(true);
        if (!control.signal.aborted) await select(thread.id, 0, false);
      }
    } catch (error) {
      if (!control.signal.aborted) {
        steps.innerHTML = `<button class="link" data-chat="reconnect">${tr('重新连接对话', 'Reconnect to chat')}</button>`;
        report(error);
      }
    } finally { cancelAnimationFrame(frame); }
  }

  async function select(id, target, clear = true) {
    const seq = ++version;
    session.stream?.abort();
    const thread = id ? await request('read', { id }) : { turns: [], pure: localStorage.getItem(pureKey) === '1' };
    if (!current() || seq !== version) return;
    if (thread.id !== session.thread.id) previews.clear();
    session.thread = thread;
    localStorage.setItem(key, thread.id || '');
    history.replaceState(null, '', '?project=' + project + '&view=chat' + (id ? '&chat=' + id : ''));
    if (narrow.matches) root.classList.add('chat-collapsed');
    if (clear) archives = !!thread.archived;
    input.reset(thread, clear);
    render(thread, target);
    if (thread.running) stream(thread);
    await historyRows();
  }

  function dialog(title, html, label, save) {
    show(title, `<form class="content" data-kind="chat">${html}
      <div class="actions"><button class="control" type="button" data-do="close">${tr('取消', 'Cancel')}</button>
      <button class="primary">${label}</button></div></form>`);
    const form = panel.querySelector('form');
    form._save = async data => {
      await save(data);
      if (form.isConnected) panel.close();
    };
  }

  // Ticket updates include the start and end of branch work. Reuse the board refresh.
  session.syncContext = async () => {
    const next = await request('context');
    if (!current()) return;
    Object.assign(ctx, next);
    contextInfo();
  };

  async function contextDialog() {
    await session.syncContext();
    if (!current()) return;
    const preview = async () => {
      const output = $('#chat-docs');
      try {
        const docs = await request('documents');
        output.innerHTML = docs.map(d => `<details><summary>${icon('FileText', 15)}${esc(d.path)}</summary>
          <pre>${esc(d.text)}</pre></details>`).join('');
      } catch (error) { output.textContent = error.message; }
    };
    dialog(tr('项目上下文', 'Project context'), `<div class="context">${icon('Folder')}${esc(ctx.cwd || ctx.name)}</div>
      <p>${tr('对话可以用原生工具读取和搜索工程。主工程空闲时，本轮可直接编辑，其他对话仍可讨论和发布需求。有分支任务时，仅可通过看板保存 docs/ 下的文件。修改由制作人手动提交。发送会使用所选平台的模型额度。', 'Chats can read and search with native tools. While one chat edits an idle main project, others can discuss and publish tickets. During branch work, save only in docs/ through the board. The producer commits changes manually. Sending uses the provider’s quota.')}</p>
      <div id="chat-docs"></div>
      <button type="button" id="chat-refresh" class="link">${icon('RefreshCw', 14)}${tr('重新加载', 'Reload')}</button>
      ${ctx.cwd ? `<label>${tr('项目常驻文档', 'Pinned project documents')}<small> · ${tr('每行一个工程相对路径', 'One project-relative path per line')}</small>
        <textarea name="paths" rows="4" placeholder="Docs/GameDesign.md">${esc(ctx.paths.join('\n'))}</textarea></label>` :
        `<p>${tr('尚未绑定工程。可上传参考资料，或在执行设置中绑定工程。', 'Upload reference material or connect a folder in execution settings.')}</p>
          <button type="button" class="control" data-do="ac-settings">${tr('执行设置', 'Execution settings')}</button>`}`,
      tr('保存', 'Save'), async data => {
        const paths = [...new Set((data.get('paths') || '').split('\n').map(s => s.trim()).filter(p => p && !ctx.auto.includes(p)))];
        await request('pin', { paths });
        ctx.paths = paths;
        contextInfo();
      });
    $('#chat-refresh').onclick = preview;
    await preview();
  }

  function manageThread(thread) {
    const { id } = thread;
    dialog(tr('管理对话', 'Manage chat'), `<label>${tr('对话标题', 'Title')}<input name="title" required autofocus maxlength="120" value="${esc(thread.title)}"></label>
      <button type="button" class="flat" id="chat-archive">${icon('Archive')}${thread.archived ? tr('取消归档', 'Unarchive') : tr('归档', 'Archive')}</button>
      <button type="button" class="flat danger" id="chat-delete">${icon('Trash2')}${tr('删除对话', 'Delete chat')}</button>`,
      tr('保存', 'Save'), async data => {
        await request('rename', { id, value: data.get('title') });
        await select(id, 0, false);
      });
    $('#chat-archive').onclick = () => request('archive', { id, value: !thread.archived }).then(() => {
      panel.close();
      return select();
    }).catch(report);
    $('#chat-delete').onclick = () => dialog(tr('删除对话', 'Delete chat'),
      `<p>${tr('永久删除这段本地对话和附件，已发布的需求会保留。', 'Delete this local conversation and attachments permanently? Published tickets will remain.')}</p>`,
      tr('删除', 'Delete'), async () => {
        await request('delete', { id });
        await refresh(true);
        await select();
      });
  }

  function edit(thread, batch, index) {
    const card = batch.cards[index];
    const check = (name, value, label) => `<label class="chat-check"><input type="checkbox" name="${name}" value="${value}"
      ${card[name].includes(value) ? 'checked' : ''}>${esc(label)}</label>`;
    const images = new Map(thread.turns.flatMap(turn => turn.inputs.images.map(f => [f.id, f.name])));
    const earlier = batch.cards.slice(0, index).map((d, i) => check('after', i + 1, d.title));
    const existing = card.dependsOn.map(id => check('dependsOn', id, ticketNo(id)));
    const extras = (title, list) => list.length ? `<h3>${title}</h3>${list.join('')}` : '';
    editor(card, {
      choices: extras(tr('建议前置需求', 'Suggested prerequisites'), [...earlier, ...existing]) +
        extras(tr('附上对话图片', 'Attach chat images'), [...images].map(([id, name]) => check('imageIds', id, name))),
      async save(payload, data) {
        for (const key of ['imageIds', 'after', 'dependsOn']) payload[key] = data.getAll(key).map(Number);
        const cards = batch.cards.with(index, payload);
        await request('edit', { id: thread.id, turn: batch.id, draftVersion: thread.draftVersion, cards });
        panel.close();
        await select(thread.id, batch.id, false);
      },
    });
  }

  async function action(btn) {
    const { chat: act, id } = btn.dataset;
    const thread = session.thread;
    const batch = thread.turns.findLast(t => t.cards.length);
    switch (act) {
      case 'side': return root.classList.toggle('chat-collapsed');
      case 'new': search.value = ''; return select();
      case 'pure':
        localStorage.setItem(pureKey, thread.pure ? '0' : '1');
        if (thread.id) toast(tr('已新开对话，原对话保留在历史中', 'Started a new chat. The previous chat is in your history.'));
        archives = false;
        search.value = '';
        return select(0, 0, false);
      case 'select': return select(Number(id));
      case 'archives': archives = !archives; return historyRows();
      case 'starter': return input.start(starters[Number(id)][2]);
      case 'manage': return manageThread(thread);
      case 'context': return contextDialog();
      case 'copy-code': return copy(btn.closest('pre').querySelector('code').textContent);
      case 'copy': return copy(thread.turns.find(t => t.id === Number(btn.closest('[data-turn]').dataset.turn)).answer);
      case 'retry': return input.submit(thread.turns.at(-1).id);
      case 'send': return input.submit();
      case 'reload': return input.reload();
      case 'reconnect': return select(thread.id, 0, false);
      case 'attach': return input.attach();
      case 'remove': return input.remove(Number(id));
      case 'ticket':
      case 'path': return input.pick(act);
      case 'preview': {
        const img = btn.querySelector('img');
        const { url } = await request('image', { id: thread.id, image: Number(img.dataset.image) });
        if (btn.isConnected) show(esc(img.alt), `<img src="${url}" style="display:block;width:100%" alt="">`);
        return;
      }
      case 'edit': return edit(thread, batch, Number(id));
      case 'publish': {
        btn.disabled = true;
        try {
          const ids = await request('publish', { id: thread.id, turn: batch.id, draftVersion: thread.draftVersion, actor: s.user });
          toast(tr('已发布 ', 'Published ') + ids.map(ticketNo).join(' · '));
          await refresh(true);
          if (current() && session.thread === thread) await select(thread.id, batch.id, false);
        } finally { btn.disabled = false; }
      }
    }
  }
  root.onclick = e => {
    if (narrow.matches && e.target.matches('.chat-main')) root.classList.add('chat-collapsed');
    const btn = e.target.closest('[data-chat]');
    if (btn) action(btn).catch(report);
    if (!e.target.closest('#chat-picker, [data-chat=path], [data-chat=ticket]')) $('#chat-picker').hidden = true;
  };
  search.oninput = () => historyRows().catch(report);
  contextInfo();
  const rows = await historyRows();
  if (current()) {
    const wanted = requested || Number(localStorage.getItem(key));
    await select(rows.some(row => row.id === wanted) ? wanted : 0, target);
  }
}
