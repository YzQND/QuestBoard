import { tr, message } from './i18n.js';
import { state as s, esc, icon, avatar, when, category, priority, ticketNo, status, actorLabel, projectLabel } from './ui.js';
import { help } from './button-help.js';

let md;
export async function loadMarkdown() {
  if (md) return;
  await import('/markdown-it.js');
  md = window.markdownit({ breaks: true }).disable('image');
  md.validateLink = href => /^https?:\/\//i.test(href);
  md.renderer.rules.link_open = (tokens, i, options, env, renderer) => {
    tokens[i].attrSet('target', '_blank');
    tokens[i].attrSet('rel', 'noreferrer');
    return renderer.renderToken(tokens, i, options);
  };
}

export function toolButton(action, glyph, title, label = '', attrs = '') {
  return `<button type="button" class="flat ${label ? '' : 'square'}" data-chat="${action}" title="${esc(title)}" aria-label="${esc(title)}" ${attrs}>${icon(glyph, 17)}${label}${label ? help('chat-' + action) : ''}</button>`;
}

export function layout() {
  const back = tr('返回需求看板', 'Back to board');
  return `<aside class="chat-sidebar">
    <button class="control chat-new" data-chat="new">${icon('SquarePen', 17)}${tr('新建对话', 'New chat')}</button>
    <label class="chat-search">${icon('Search', 15)}<input type="search" placeholder="${tr('搜索对话', 'Search chats')}" maxlength="150"></label>
    <nav id="chat-list"></nav>
    <button class="flat" data-chat="archives">${icon('Archive')}<span></span></button>
  </aside>
  <section class="chat-main">
    <div class="chat-top">
      ${toolButton('side', 'PanelLeft', tr('对话列表', 'Chat list'))}
      <button class="flat square" data-do="chat" title="${back}" aria-label="${back}">${icon('ArrowLeft', 18)}</button>
      <h1 id="chat-title"></h1>
      <div class="spacer"></div>
      ${toolButton('new', 'SquarePen', tr('新建对话', 'New chat'), '', 'id="chat-quick-new"')}
      ${toolButton('context', 'BookOpen', tr('项目上下文', 'Project context'), '<span id="chat-count"></span>')}
      ${toolButton('manage', 'Ellipsis', tr('管理对话', 'Manage chat'))}
    </div>
    <div id="chat-scroll"><div id="chat-log" class="chat-width" role="log"></div></div>
    <div class="chat-bottom chat-width">
      <div id="chat-picker" hidden></div>
      <div class="chat-composer">
        <div id="chat-attachments"></div>
        <textarea id="chat-text" rows="2" maxlength="20000" aria-label="${tr('消息', 'Message')}"
          placeholder="${tr('聊聊你的想法，输入 @ 引用工程文件或 # 引用需求…', 'Discuss an idea, @ a file or # a ticket…')}"></textarea>
        <div class="chat-tools">
          <input type="file" multiple id="chat-files" hidden>
          ${toolButton('attach', 'Paperclip', tr('添加图片或文件', 'Add images or files'))}
          ${toolButton('path', 'AtSign', tr('引用工程文件', 'Reference project files'))}
          ${toolButton('ticket', 'Hash', tr('引用已有需求', 'Reference a ticket'))}
          <button type="button" class="flat" id="chat-pure" data-chat="pure" role="switch" aria-checked="false" disabled
            title="${tr('不自动添加提示词或项目资料，保留看板工具。切换模式会新开对话。', 'Skip automatic instructions and project references. Board tools stay available. Switching modes starts a new chat.')}">
            <span></span>${tr('纯净模式', 'Pure mode')}${help('chat-pure')}
          </button>
          <div class="chat-selects">
            <select id="chat-provider" aria-label="${tr('对话平台', 'Chat provider')}"></select>
            <select id="chat-model" disabled aria-label="${tr('模型', 'Model')}"></select>
            <select id="chat-effort" aria-label="${tr('思考深度', 'Reasoning effort')}"></select>
          </div>
          <button class="primary square" id="chat-send" disabled data-chat="send"></button>
        </div>
      </div>
      <div class="chat-footnote">
        <span class="chat-folder">${icon('Folder', 14)}<span id="chat-root"></span></span>
        <span class="chat-permission">${icon('SquarePen', 14)}<span id="chat-access" role="status"></span></span>
        <span id="chat-commit" hidden>${tr('请在「本地变更」手动提交', 'Commit manually in Local changes')}</span>
        <span class="chat-shortcut">${tr('Shift + Enter 换行', 'Shift + Enter for a new line')}</span>
      </div>
      <div id="chat-warning" role="alert" hidden></div>
    </div>
  </section>`;
}

export function historyList(rows, id) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let label = '';
  return rows.map(row => {
    const group = row.updatedAt >= today ? tr('今天', 'Today') :
      row.updatedAt >= today - 86400000 ? tr('昨天', 'Yesterday') :
      row.updatedAt >= today - 6 * 86400000 ? tr('近七天', 'Last 7 days') : tr('更早', 'Earlier');
    const head = label === group ? '' : `<h3>${group}</h3>`;
    label = group;
    return head + `<button data-chat="select" data-id="${row.id}" title="${esc(row.title)}" aria-current="${row.id === id}">
      ${icon('MessageSquare', 15)}<span>${esc(row.title)}</span>${row.pure ? `<small>${tr('纯净', 'Pure')}</small>` : ''}</button>`;
  }).join('') || `<p>${tr('暂无对话', 'No chats here yet')}</p>`;
}

export const starters = [
  ['Lightbulb', tr('讨论设计', 'Explore an idea'), tr('我正在考虑一个新的玩法，想先讨论几个可行方案。', 'Help me explore different approaches to this gameplay idea. ')],
  ['ListTree', tr('拆分需求', 'Split a feature'), tr('帮我把下面的功能拆成多条需求草稿，建议前置关系和验收标准。', 'Split this feature into drafts with prerequisites and acceptance criteria. ')],
  ['ScanSearch', tr('检查冲突', 'Find conflicts'), tr('请查看当前项目已有需求和工程实现，分析下面的想法是否重复或冲突。', 'Check existing tickets and project files for overlaps or conflicts with this idea. ')],
];

export function welcome(pure) {
  const intro = pure
    ? tr('QuestBoard 不自动添加提示词或项目资料。你仍可查询、起草和发布需求。', 'QuestBoard skips automatic instructions and project references. You can still look up, draft and publish tickets.')
    : tr('和 Agent 一起推敲方案，想法成熟后就能发布到看板。', 'Explore a design together and publish tickets when you’re ready.');
  return `<section class="chat-welcome">
    <img src="/mark.svg" alt="" width="58" height="58">
    <h2>${tr('今天想做点什么？', 'What are we building today?')}</h2>
    <p>${intro}</p>
    ${pure ? '' : `<div>${starters.map(([glyph, label], i) =>
      `<button class="control" data-chat="starter" data-id="${i}">${icon(glyph)}${label}</button>`).join('')}</div>`}
  </section>`;
}

const tools = {
  list_project_files: tr('浏览工程目录', 'Browse project files'),
  read_project_file: tr('读取工程文件', 'Read project file'),
  write_project_file: tr('写入工程文件', 'Write project file'),
  list_tickets: tr('搜索已有需求', 'Search tickets'), get_ticket: tr('查看需求', 'Read ticket'),
  draft_ticket: tr('整理需求草稿', 'Draft tickets'),
  create_ticket: tr('请求发布需求', 'Request publication'),
};

export function progress(steps, running) {
  const summary = running ? tr('正在处理', 'Working') : tr('工作过程', 'Activity');
  return `<summary>${running ? '<i class="chat-pulse"></i>' : icon('CheckCheck', 15)}${summary}
    <span>${steps.length}</span>${icon('ChevronDown', 13)}</summary>` + steps.map(step => {
    const [name, ...detail] = step.split(' · ');
    const label = Object.hasOwn(tools, name) ? [tools[name], ...detail].join(' · ') : step;
    return `<div>${icon('ChevronRight', 13)}${esc(label)}</div>`;
  }).join('');
}

export function renderMarkdown(node, text, copyCode = true) {
  node.innerHTML = md.render(text);
  if (copyCode) for (const pre of node.querySelectorAll('pre')) {
    pre.insertAdjacentHTML('afterbegin', toolButton('copy-code', 'Copy', tr('复制代码', 'Copy code')));
  }
  for (const table of node.querySelectorAll('table')) {
    const wrap = document.createElement('div');
    table.replaceWith(wrap);
    wrap.className = 'chat-table';
    wrap.append(table);
  }
}

export function published(ids, cards) {
  return ids.map((id, i) => {
    const ticket = s.tickets.find(t => t.id === id);
    const showDispatch = ticket?.status === 'open' && !ticket.dispatchStatus && !ticket.provider?.startsWith('mcp');
    return `<article class="chat-published">
      <p>${icon('CircleCheck', 17)}${tr('已发布到 ', 'Published to ')}${esc(projectLabel())}</p>
      <h3>${ticketNo(id)}　${esc(ticket?.title ?? cards[i].title)}</h3>
      <div>${ticket ? status(ticket.status) + priority(ticket.priority) : ''}<div class="spacer"></div>
        ${ticket ? `<button class="flat" data-do="detail" data-id="${id}">${tr('查看需求', 'View ticket')}</button>` : tr('已移除', 'Removed')}
        ${showDispatch ? `<button class="control" data-do="ac-dispatch" data-id="${id}">${icon('ArrowRight', 14)}${tr('分派任务', 'Dispatch')}${help('ac-dispatch')}</button>` : ''}
      </div></article>`;
  }).join('');
}

export function draftCards(turn, editable) {
  const { id, cards, tickets } = turn;
  if (!cards.length) return '';
  if (tickets.length) return `<div data-published="${id}">${published(tickets, cards)}</div>`;
  const count = cards.length === 1 ? '' : ` · ${cards.length}`;
  return `<section class="chat-drafts">
    <div>${icon('NotebookPen')}<b>${tr('需求草稿', 'Ticket draft')}${count}</b></div>
    ${cards.map((card, i) => {
      const deps = card.after.map(n => tr('草稿 ', 'Draft ') + n).concat(card.dependsOn.map(ticketNo));
      return `<article>
        <h3>${count ? i + 1 + '. ' : ''}${esc(card.title)}</h3>
        <div>${category(card.category)}${priority(card.priority)}
          ${card.imageIds.length ? icon('Image') + card.imageIds.length : ''}<div class="spacer"></div>
          ${editable ? toolButton('edit', 'Pencil', tr('编辑草稿', 'Edit draft'), tr('编辑', 'Edit'), `data-id="${i}"`) : ''}
        </div>
        <p>${esc(card.description)}</p>
        ${card.acceptance ? `<b>${tr('验收标准', 'Acceptance criteria')}</b><p>${esc(card.acceptance)}</p>` : ''}
        ${deps.length ? `<p class="chat-deps">${tr('建议前置', 'Suggested first')} · ${deps.join(' · ')}</p>` : ''}
      </article>`;
    }).join('')}
    ${editable ? `<div><small>${tr('发布后手动分派', 'Dispatch manually after publishing')}</small><div class="spacer"></div>
      <button class="primary" data-chat="publish">${icon('ArrowUpRight')}${tr('发布到看板', 'Publish to board')}${count}</button></div>` : ''}
  </section>`;
}

export function exchange(turn, provider, { running, latest, last }) {
  const { inputs, id } = turn;
  const references = inputs.files.map(f => icon('FileText') + esc(f))
    .concat(inputs.paths.map(f => '@ ' + esc(f)), inputs.tickets.map(ticketNo));
  const retry = last && !running && !turn.tickets.length;
  return `<article class="chat-turn" data-turn="${id}">
    <div class="chat-human">
      <div class="chat-references">${references.map(v => `<span>${v}</span>`).join('')}
        ${inputs.images.map(f => `<button data-chat="preview"><img alt="${esc(f.name)}" data-image="${f.id}"></button>`).join('')}</div>
      <p title="${esc(actorLabel(turn.actor))} · ${when(turn.createdAt)}">${esc(turn.prompt)}</p>
    </div>
    <div class="chat-agent">${avatar(provider)}<b>${esc(provider)}</b><small>${esc(turn.model)}</small><time>${when(turn.createdAt)}</time></div>
    <details class="chat-steps">${progress(turn.steps, running)}</details>
    <div class="chat-markdown"></div>
    <div class="chat-outcome">${draftCards(turn, !running && latest)}</div>
    ${turn.error ? `<div class="chat-error">${esc(message(turn.error))}</div>` : ''}
    <div class="chat-reply-actions">${turn.answer ? toolButton('copy', 'Copy', tr('复制回复', 'Copy reply')) : ''}
    ${retry ? toolButton('retry', 'RotateCcw', tr('重新生成', 'Regenerate'), turn.error ? tr('重试', 'Retry') : '') : ''}</div>
  </article>`;
}
