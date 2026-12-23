import { categoryLabel, en, sampleText, setLanguage, tr } from './i18n.js';
import { openProject, submitProject } from './project.js';
import {
  $,
  actorLabel,
  projectLabel,
  ticketText,
  esc,
  icon,
  state as s,
  api,
  status,
  statuses,
  category,
  priority,
  priorities,
  owner,
  assignment,
  avatar,
  when,
  remaining,
  ticketNo,
  projectName,
  options,
  panel,
  report,
  show,
  toast,
} from './ui.js';
import { help } from './button-help.js';
import {
  detail,
  editor,
  guide,
  ticketAction,
  refreshDetail,
  submitForm,
  resetPanel,
  updateLease,
} from './ticket.js';
import { openCenter, centerAction, submitCenter, syncCenter } from './center.js';
import { openChat, closeChat, syncChat } from './chat.js';
import { checkLocalChanges } from './workshop.js';
import { initUpdates } from './update.js';

// Translate only labels marked in the static page, before any project or ticket content is rendered.
if (en) {
  document.documentElement.lang = 'en';
  document.title = 'QuestBoard · Tickets';
  for (const el of document.querySelectorAll('[data-en]')) el.textContent = el.dataset.en;
  for (const el of document.querySelectorAll('[data-en-title]')) el.title = el.dataset.enTitle;
  for (const el of document.querySelectorAll('[data-en-label]')) el.setAttribute('aria-label', el.dataset.enLabel);
  $('#project').textContent = 'Select project';
  $('#search').placeholder = $('#search').dataset.enLabel;
  $('#language').lang = 'zh-CN';
  $('#language span').textContent = '中文';
  $('#language').title = '切换到中文';
  $('#language').setAttribute('aria-label', '切换到中文');
}

const search = $('#search');
const pop = $('#pop');
const workspace = $('#workspace');
const sorters = {
  优先级: (a, b) => a.priority.localeCompare(b.priority) || a.id - b.id,
  最近更新: (a, b) => b.updatedAt - a.updatedAt || b.id - a.id,
  最新创建: (a, b) => b.id - a.id,
};
const sortLabels = {
  优先级: tr('优先级', 'Priority'), 最近更新: tr('最近更新', 'Updated'), 最新创建: tr('最新创建', 'Newest'),
};
const filterNames = {
  category: tr('分类', 'Category'), priority: sortLabels.优先级, agent: tr('执行者', 'Assignee'), status: tr('状态', 'Status'),
};
function filterLabel(key, value) {
  if (key === 'status') return statuses[value][0];
  if (key === 'category') return categoryLabel(value);
  if (key === 'agent') return actorLabel(value);
  return value;
}
const leaseLeft = t => en ? remaining(t) + ' left' : '剩余 ' + remaining(t);
const unique = (field) => [...new Set(s.tickets.map((t) => t[field]).filter(Boolean))].sort();
const active = () => s.tickets.filter((t) => t.status === 'active');
const limits = {};
function pageOf(group, key, renderRow) {
  const size = limits[key] || 40;
  const more =
    group.length > size
      ? `<button class="flat add" data-do="more" data-value="${key}">${en ? `Load more (${group.length - size} left)` : `继续加载（剩余 ${group.length - size}）`}</button>`
      : '';
  return group.slice(0, size).map(renderRow).join('') + more;
}
const image = (t) =>
  t.images.length ? `<img loading="lazy" alt="" src="/api/images/${t.images[0].id}?thumb=1">` : '';
function counts(t) {
  return `<span class="counts">
    ${t.imageCount ? `<span title="${tr('附件', 'Attachments')}">${icon('Paperclip', 14)}${t.imageCount}</span>` : ''}
    ${t.commentCount ? `<span title="${tr('评论', 'Comments')}">${icon('MessageSquare', 14)}${t.commentCount}</span>` : ''}
  </span>`;
}
function card(t) {
  const main = `<button class="card" data-do="detail" data-id="${t.id}">
    ${image(t)}
    <span class="cardbody">
      <span class="cardtop">${category(t.category)}${priority(t.priority)}<span class="num">${ticketNo(t.id)}</span></span>
      <strong>${esc(ticketText(t.title))}</strong>
      <span class="summary">${esc(t.reopenReason ? tr('本轮问题 · ', 'Rework · ') + t.reopenReason : ticketText(t.description))}</span>
      <span class="foot">${assignment(t)}${counts(t)}</span>
    </span>
  </button>`;
  if (t.status !== 'review' || t.pendingIntegration == null) return main;
  const action = t.pendingIntegration
    ? `<button class="flat" data-do="ac-work" data-id="${t.id}">${icon('GitBranch', 15)}${tr('查看合入进度', 'View integration')}</button>`
    : `<button class="flat" data-do="accept-card" data-id="${t.id}" data-revision="${t.revision}"
        aria-label="${tr('验收通过', 'Accept')} ${ticketNo(t.id)}">${icon('Check', 15)}${tr('验收通过', 'Accept')}</button>`;
  return `<div class="review-card">${main}${action}</div>`;
}
function list(items) {
  return `<div class="table"><div class="row labels"><span>${tr('需求', 'Ticket')}</span><span>${filterNames.status}</span><span>${filterNames.priority}</span><span>${filterNames.category}</span><span>${filterNames.agent}</span><span>${sortLabels.最近更新}</span></div>
    ${pageOf(
      items,
      'list',
      (t) => `<button class="row" data-do="detail" data-id="${t.id}">
      <span class="subject"><span class="num">${ticketNo(t.id)}</span>${image(t)}<b>${esc(ticketText(t.title))}</b>${counts(t)}</span>
      ${status(t.status)}${priority(t.priority)}${category(t.category)}${assignment(t)}<time>${when(t.updatedAt)}</time>
    </button>`,
    )}</div>`;
}
function board(items) {
  const lanes = s.filters.status ? [s.filters.status] : Object.keys(statuses);
  return `<div class="board ${lanes.length === 1 ? 'focus' : ''}">${lanes
    .map((key) => {
      const group = items.filter((t) => t.status === key);
      return `<section class="lane">
      <div class="lanehead">${status(key)}<span class="number">${group.length}</span><div class="spacer"></div>
        <button class="flat square" data-do="focus" data-value="${key}" title="${lanes.length === 1 ? tr('显示全部列', 'Show all columns') : tr('只看', 'Focus on ') + statuses[key][0]}">${icon(lanes.length === 1 ? 'Minimize2' : 'Maximize2', 14)}</button>
      </div>
      <div class="stack">${pageOf(group, key, card) || `<div class="placeholder">${tr('暂无需求', 'No tickets')}</div>`}</div>
      ${key === 'open' ? `<button class="flat add" data-do="new">${icon('Plus')}${tr('新建需求', 'New ticket')}</button>` : ''}
    </section>`;
    })
    .join('')}</div>`;
}
function matches(t) {
  const q = search.value.trim().toLowerCase();
  return (
    Object.entries(s.filters).every(([key, v]) => t[key] === v) &&
    (!q ||
      [t.title, t.description, t.reopenReason, t.category, t.creator, t.agent, t.acceptance, t.result, t.verification,
        categoryLabel(t.category), actorLabel(t.creator), actorLabel(t.agent),
        ...[t.title, t.description, t.acceptance, t.result, t.verification].filter(Boolean).map(ticketText)]
        .join(' ')
        .toLowerCase()
        .includes(q) ||
      t.id === Number(q.replace(/^#/, '')))
  );
}
function render() {
  const scrolled = workspace.querySelector('.board,.table')?.scrollLeft;
  const items = s.tickets.filter(matches).sort(sorters[s.sort]);
  const filters = Object.entries(s.filters);
  $('#total').textContent = items.length;
  for (const btn of document.querySelectorAll('.switch button'))
    btn.setAttribute('aria-pressed', btn.dataset.do === s.view);
  $('#sortname').textContent = sortLabels[s.sort];
  $('#filtercount').textContent = filters.length || '';
  $('#chips').innerHTML = filters
    .map(
      ([k, v]) =>
        `<button data-do="clear-one" data-value="${k}">${esc(filterLabel(k, v))}${icon('X', 13)}</button>`,
    )
    .join('');
  const agents = [...new Set(active().map((t) => t.agent))];
  $('#agents').innerHTML = `<span class="faces">${
    agents
      .slice(0, 4)
      .map((n) => avatar(n))
      .join('') || icon('Bot', 18)
  }</span><span>${en ? `${agents.length} active agent${agents.length === 1 ? '' : 's'}` : `${agents.length} 个 Agent 执行中`}</span>`;
  if (!items.length) {
    const empty = !s.tickets.length;
    const sample = s.projects.find((p) => p.name === '浮岛纪行（示例）');
    workspace.innerHTML = empty
      ? `<div class="empty">
          <div class="welcome">${icon('Sparkles',21)}<img src="/mark.svg" width="56" height="56" alt="">${icon('Sparkles',16)}</div>
          <h2>${s.project ? tr('创建第一条需求', 'Create your first ticket') : tr('创建你的第一个游戏项目', 'Create your first game project')}</h2>
          <p>${tr('写下预期效果，附上参考图和验收标准。<br>Agent 接单后会在这里回填进度和成果。', 'Describe the goal, add reference images and set acceptance criteria.<br>Follow progress and review your agent’s work here.')}</p>
          <button class="primary" data-do="${s.project ? 'new' : 'new-project'}">${icon('Plus')}${s.project ? tr('新建需求', 'New ticket') : tr('新建项目', 'New project') + help('new-project')}</button>
          ${sample && sample.id !== s.project ? `<button class="control" data-do="pick" data-id="${sample.id}">${tr('查看示例看板', 'View sample board')}</button>` : ''}
        </div>`
      : `<div class="empty">${icon('SearchX',36)}<h2>${tr('没有匹配的需求', 'No matching tickets')}</h2>
          <p>${tr('试试其他关键词或筛选条件。', 'Try different keywords or filters.')}</p>
          <button class="control" data-do="clear">${tr('清除筛选', 'Clear filters')}</button></div>`;
  } else workspace.innerHTML = s.view === 'list' ? list(items) : board(items);
  const boardView = workspace.querySelector('.board,.table');
  if (scrolled && boardView) boardView.scrollLeft = scrolled;
}
function top() {
  const name = projectName() || tr('选择项目', 'Select project');
  document.title = projectLabel(name) + (s.demo ? ' · QuestBoard Demo' :
    document.body.dataset.preview === 'true' ? tr(' · QuestBoard · 开发预览', ' · QuestBoard · Preview') : ' · QuestBoard');
  const sample = name === '浮岛纪行（示例）';
  $('#project').innerHTML =
    `${sample ? '<span class="isle"></span>' : icon('Gamepad2', 21)}<b>${esc(sample ? sampleText('浮岛纪行') : projectLabel(name))}</b>
    ${sample ? `<small>${tr('示例', 'Sample')}</small>` : ''}${icon('ChevronDown', 15)}`;
  $('#profile').innerHTML = `${avatar(s.user, true)}<span>${esc(actorLabel(s.user))}</span>${icon('ChevronDown', 14)}`;
}
function resetFilters() {
  s.filters = {};
  search.value = '';
}

let sequence = 0;
let tag;
async function refresh(force = false) {
  const current = ++sequence;
  try {
    const projects = await api('projects');
    if (current !== sequence) return;
    if (!projects.some((p) => p.id === s.project)) s.project = projects.at(-1)?.id || 0;
    const response = s.project
      ? await fetch('/api/tickets?project=' + s.project, {
          headers: !force && tag ? { 'If-None-Match': tag } : {},
        })
      : null;
    const unchanged = response?.status === 304;
    const rows = !response ? [] : unchanged ? s.tickets : await response.json();
    if (current !== sequence) return;
    if (response && !unchanged && !response.ok) throw new Error(rows.error);
    tag = response?.headers.get('ETag');
    s.projects = projects;
    s.tickets = rows;
    checkLocalChanges(projects.find(p => p.id === s.project));
    $('#sync').textContent = tr('已同步', 'Synced');
    $('#sync').className = 'live';
    if (!unchanged) {
      top();
      render();
      syncChat();
      if (panel.open && panel.querySelector('.agents')) agents();
    }
    await refreshDetail();
  } catch (error) {
    if (current !== sequence) return;
    $('#sync').className = 'offline';
    $('#sync').textContent = tr('连接中断', 'Offline');
    if (force) report(error);
  }
}
async function selectProject(id) {
  const chatting = !$('#chat').hidden;
  if (chatting) closeChat();
  s.project = Number(id);
  history.replaceState(null, '', '?project=' + s.project + ($('#center').hidden ? '' : '&view=center'));
  localStorage.qbProject = s.project;
  resetFilters();
  s.tickets = [];
  workspace.innerHTML = '';
  if (!$('#center').hidden) openCenter(true);
  top();
  await refresh(true);
  if (chatting && s.project === Number(id)) await openChat(refresh);
}
function menu(anchor, html) {
  pop.innerHTML = html;
  pop.hidden = false;
  const box = anchor.getBoundingClientRect();
  pop.style.left = Math.max(10, Math.min(box.left, innerWidth - pop.offsetWidth - 10)) + 'px';
  pop.style.top = box.bottom + 7 + 'px';
}
function filters(btn) {
  const values = {
    category: unique('category'),
    priority: Object.keys(priorities),
    agent: unique('agent'),
    status: Object.keys(statuses),
  };
  menu(
    btn,
    `<div class="filters"><div><b>${tr('筛选需求', 'Filter tickets')}</b><button class="link" data-do="clear">${tr('重置', 'Reset')}</button></div>
    ${Object.entries(values)
      .map(
        ([key, v]) => `<label>${filterNames[key]}<select data-filter="${key}">
      <option value="">${tr('全部', 'All')}</option>${options(v, s.filters[key], value => filterLabel(key, value))}
    </select></label>`,
      )
      .join('')}<button class="primary" data-do="dismiss">${tr('完成', 'Done')}</button></div>`,
  );
}
function agents() {
  show(
    tr('执行中的 Agent', 'Active agents'),
    `<div class="content agents">${
      active()
        .map(
          (t) =>
            `<button class="work" data-do="detail" data-id="${t.id}">${owner(t.agent)}<b>${esc(ticketText(t.title))}</b><small>${leaseLeft(t)}</small></button>`,
        )
        .join('') || `<p>${tr('当前没有进行中的需求。', 'No tickets in progress.')}</p>`
    }<p>${tr('显示当前接单人与租约剩余时间。每次心跳或提交进度会将租约延长至 60 分钟。', 'Each claim lasts 60 minutes. Heartbeats and progress updates renew the claim for another hour.')}</p>
    <button class="control" data-do="guide">${icon('SquareTerminal')}${tr('Agent 接入', 'Connect agent')}</button></div>`,
  );
}
function nameDialog() {
  show(
    tr('操作人名称', 'Display name'),
    `<form class="content" data-kind="profile">
    <label>${tr('用于署名和接单', 'Name for comments and claims')}<input name="name" value="${esc(actorLabel(s.user))}" maxlength="64" placeholder="${tr('制作人', 'Producer')}" autofocus required></label>
    <p>${tr('仅修改此浏览器使用的名称，已有记录保留原署名。', 'Only this browser will use the new name. Earlier entries keep their original author.')}</p>
    <div class="actions"><button class="control" type="button" data-do="close">${tr('取消', 'Cancel')}</button><button class="primary">${tr('保存', 'Save')}</button></div></form>`,
  );
}
async function handle(btn) {
  const { do: act, value, id } = btn.dataset;
  const toggle = !pop.hidden && pop.dataset.act === act;
  pop.hidden = true;
  pop.dataset.act = act;
  if (toggle) return;
  if (act.startsWith('ac-') || act.startsWith('wb-')) return centerAction(btn);
  const check = icon('Check', 16);
  switch (act) {
    case 'language':
      return setLanguage();
    case 'projects':
      return menu(
        btn,
        `<div class="menuhead">${tr('切换项目', 'Switch project')}</div>${s.projects
          .map(
            (p) =>
              `<button data-do="pick" data-id="${p.id}">${icon('Gamepad2')}<span>${esc(projectLabel(p.name))}</span>${p.id === s.project ? check : ''}</button>`,
          )
          .join('')}
      <button class="link divide" data-do="new-project">${icon('Plus')}${tr('新建项目', 'New project')}</button>`,
      );
    case 'pick':
      return selectProject(id);
    case 'profile':
      return nameDialog();
    case 'chat':
      if (!s.project) return openProject();
      if (!$('#chat').hidden && !id) {
        closeChat();
        history.replaceState(null, '', '?project=' + s.project);
        return refresh(true);
      }
      if (panel.open) panel.close();
      if (!$('#center').hidden) openCenter(false);
      return openChat(refresh, Number(id), Number(btn.dataset.turn));
    case 'center':
      if (!s.project) return openProject();
      if ($('#center').hidden) return openCenter(true);
      openCenter(false);
      // A delivery may have merged since the board's last background poll.
      return refresh(true);
    case 'new-project':
      return openProject();
    case 'agents':
      return agents();
    case 'guide':
      return guide();
    case 'new':
      return s.project ? editor() : openProject();
    case 'close':
      return panel.close();
    case 'dismiss':
      return;
    case 'filter':
      return filters(btn);
    case 'clear':
      resetFilters();
      break;
    case 'clear-one':
      delete s.filters[value];
      break;
    case 'focus':
      if (s.filters.status) delete s.filters.status;
      else s.filters.status = value;
      break;
    case 'sort':
      return menu(
        btn,
        Object.keys(sorters)
          .map(
            (k) =>
              `<button data-do="order" data-value="${k}"><span>${sortLabels[k]}</span>${s.sort === k ? check : ''}</button>`,
          )
          .join(''),
      );
    case 'order':
      s.sort = value;
      break;
    case 'more':
      limits[value] = (limits[value] || 40) + 40;
      break;
    case 'board':
    case 'list':
      s.view = localStorage.qbView = act;
      break;
    case 'detail':
      return detail(Number(id));
    case 'accept-card': {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await api('tickets/' + id + '/accept', { actor: s.user, revision: Number(btn.dataset.revision) });
        toast(ticketNo(Number(id)) + tr(' 已验收', ' accepted'));
      } finally {
        await refresh(true);
        btn.disabled = false;
      }
      return;
    }
    default:
      return ticketAction(btn, refresh);
  }
  render();
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-do]');
  if (btn) handle(btn).catch(report);
  else if (!pop.contains(e.target)) pop.hidden = true;
});
pop.addEventListener('change', (e) => {
  const key = e.target.dataset.filter;
  if (e.target.value) s.filters[key] = e.target.value;
  else delete s.filters[key];
  render();
});
window.addEventListener('resize', () => (pop.hidden = true));
window.addEventListener('scroll', () => (pop.hidden = true));
panel.addEventListener('close', resetPanel);
panel.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const submit = e.submitter;
  if (submit?.disabled) return;
  if (submit) submit.disabled = true;
  try {
    const kind = form.dataset.kind;
    if (kind === 'chat') {
      await form._save(new FormData(form));
    } else if (kind?.startsWith('ac-')) {
      await submitCenter(form, refresh);
    } else if (kind === 'project') {
      await submitProject(form, selectProject);
    } else if (kind === 'profile') {
      const name = form.elements.namedItem('name').value.trim();
      if (!name) throw new Error(tr('请填写名称', 'Enter a name.'));
      if (name !== actorLabel(s.user)) s.user = localStorage.qbUser = name;
      panel.close();
      top();
    } else {
      const created = await submitForm(form);
      if (created) resetFilters();
      await refresh(true);
    }
  } catch (error) {
    report(error);
  } finally {
    if (submit) submit.disabled = false;
  }
});
search.addEventListener('input', render);
document.addEventListener('keydown', (e) => {
  if (panel.open || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') pop.hidden = true;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (!$('#chat').hidden) return;
  if (e.key === '/' && $('#center').hidden) {
    e.preventDefault();
    search.focus();
  }
  if (e.key.toLowerCase() === 'n') {
    e.preventDefault();
    $('[data-do=new]').click();
  }
});
for (const el of document.querySelectorAll('[data-icon]')) el.outerHTML = icon(el.dataset.icon);
const { guide: guidePath, preview } = document.body.dataset;
if (guidePath) s.guide = decodeURIComponent(guidePath);
if (preview === 'true') {
  document.title = tr('QuestBoard · 开发预览', 'QuestBoard · Preview');
  $('.brand b').textContent = tr('QB · 开发预览', 'QB · Preview');
  $('.brand').title = tr('独立预览数据，请使用独立测试工程', 'Preview uses separate data. Use a dedicated test project.');
}
if (document.body.dataset.demo === 'true') {
  s.demo = true;
  $('#chat-toggle').hidden = true;
  $('.brand b').textContent = tr('QB · 离线演示', 'QB · Offline demo');
  $('.brand').title = tr('演示使用临时 Git 仓库和离线执行器', 'The demo uses a temporary Git repository and offline agents.');
  $('header [data-do=guide]').hidden = true;
}
if (!s.demo && document.body.dataset.update === 'true') initUpdates();
const params = new URLSearchParams(location.search);
if (params.has('project')) s.project = Number(params.get('project'));
await refresh(true);
if (s.project && ['center', 'work'].includes(params.get('view'))) openCenter(true, undefined, params.get('view') === 'work');
if (s.project && !s.demo && params.get('view') === 'chat') {
  await openChat(refresh, Number(params.get('chat')), Number(params.get('turn'))).catch(report);
}
if (params.has('ticket')) {
  const id = Number(params.get('ticket'));
  if (s.tickets.some((t) => t.id === id)) await detail(id).catch(report);
  else report(new Error(tr('项目中没有此需求', 'Ticket not found in this project.')));
  history.replaceState(null, '', '?project=' + s.project);
}
setInterval(() => {
  if (!document.hidden) refresh();
}, 5000);
setInterval(() => {
  if (document.hidden || !panel.open) return;
  updateLease();
  for (const work of panel.querySelectorAll('.work')) {
    const t = s.tickets.find((x) => x.id === Number(work.dataset.id));
    if (t) work.querySelector('small').textContent = leaseLeft(t);
  }
}, 15000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refresh();
    syncCenter();
  }
});
