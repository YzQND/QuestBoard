import { en, tr, message, categoryLabel, ueChannel, channelLabel } from './i18n.js';
import {
  $, esc, icon, avatar, state as s, statuses, when, ticketNo, priority, panel, show, api, toast, actorLabel, projectLabel, ticketText, centerRequest as request,
} from './ui.js';
import { help } from './button-help.js';
import { closeChat } from './chat.js';
import { resetWork, syncWork, workAction, submitWork, slotStage } from './workshop.js';
import { bindStandards, selectedStandards, previewStandards } from './standards.js';

const center = $('#center');
const states = {
  queued: [tr('排队中', 'Queued'), 'gray'], starting: [tr('启动中', 'Starting'), 'violet'], running: [tr('执行中', 'Running'), 'blue'],
  stopping: [tr('停止中', 'Stopping'), 'amber'], held: [tr('待处理', 'On hold'), 'amber'], review: [tr('待验收', 'In review'), 'blue'],
  done: [tr('已完成', 'Done'), 'teal'], returned: [tr('已退回', 'Returned'), 'amber'], reopened: [tr('已重开', 'Reopened'), 'amber'],
  failed: [tr('失败', 'Failed'), 'red'], canceled: [tr('已取消', 'Canceled'), 'gray'], handed: [tr('已移交', 'Handed off'), 'gray'],
};
const live = job => ['queued', 'starting', 'running', 'stopping', 'held'].includes(job.status);
const slotFor = job => data?.agentSlots?.find(slot => slot.project === data.project && slot.job === job.id);
const inQueue = job => live(job) || !!slotFor(job);
function button(action, label, glyph, cls = 'control', id = '', hint = 'ac-' + action) {
  if (action === 'work' && !id && showWork) hint = 'ac-queue';
  return `<button type="button" class="${cls}" data-do="ac-${action}" data-id="${id}">${glyph ? icon(glyph) : ''}${label}${cls === 'link' ? '' : help(hint)}</button>`;
}
const waiting = job => job.status === 'running' && !!job.request;
const pendingDependency = job => job.status === 'queued' && job.waitingFor?.some(id => job.dependsOn?.includes(id));
const resolvable = job => job.canResolve === true && !!job.syncConflicts?.length;
const occupied = job => !job.dynamic || job.exclusive || job.paths.length > 0 || job.ue;
const jobLabel = job => {
  const slot = !live(job) && slotFor(job);
  const [title, color] = slot ? slotStage(slot.stage) : waiting(job) ? slotStage('resources')
    : pendingDependency(job) ? [tr('等待前置', 'Waiting on tickets'), 'amber'] : states[job.status] ?? [tr('未知', 'Unknown'), 'gray'];
  return `<span class="ac-tag ${color}">${title}</span>`;
};
const jobTitle = j => `<span class="num">${ticketNo(j.ticket)}</span> ${esc(ticketText(j.title))}`;
const modeName = mode => mode === 'hybrid' ? tr('混合调度', 'Hybrid') : tr('手动调度', 'Manual');
const effortLabel = id => id?.replace(/^[a-z]/, c => c.toUpperCase()) || tr('默认深度', 'Default effort');
const modelLine = ({ model, effort }) => `${esc(model || tr('默认模型', 'Default model'))} · ${esc(effortLabel(effort))}`;
let data, selection, targetTicket, sequence = 0;
let polling = false, showWork = false;

const snapshot = () => request('?project=' + s.project);
const engines = new Map([
  ['auto', tr('自动识别', 'Auto-detect')], ['unreal', 'Unreal Engine'], ['unity', 'Unity'], ['godot', 'Godot'],
  ['generic', tr('其他 / 通用', 'Other / generic')],
]);
const engineLabel = id => engines.get(id) || id;
const engineTitle = cfg => engineLabel((cfg.engine === 'auto' ? cfg.engineProfile : cfg.engine) || 'auto');

function providerOptions(providers, current) {
  return providers.map(p =>
    `<option value="${esc(p.id)}" ${current === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
}

function render(selector, html) {
  const node = center.querySelector(selector);
  if (node._rendered === html) return;
  node.innerHTML = html;
  node._rendered = html;
}

export function openCenter(open, ticket, work = false, tab) {
  if (open) closeChat();
  showWork = open && work;
  resetWork(ticket, tab);
  if (showWork) $('#wb-badge').hidden = true;
  polling = false;
  sequence++;
  data = null;
  selection = undefined;
  targetTicket = ticket;
  $('#tickets').hidden = open;
  center.hidden = !open;
  $('#center-toggle').setAttribute('aria-pressed', open);
  history.replaceState(null, '', '?project=' + s.project + (open ? '&view=' + (showWork ? 'work' : 'center') : ''));
  if (!open) {
    center.replaceChildren();
    return;
  }
  center.innerHTML = `<div class="ac-heading">
    <button class="flat square" data-do="center" title="${tr('返回需求看板', 'Back to the board')}" aria-label="${tr('返回需求看板', 'Back to the board')}">${icon('ArrowLeft', 20)}</button>
    <h1>${tr('Agent 控制中心', 'Agent Center')}</h1><span id="ac-status"></span>
    <div class="ac-actions" id="ac-tools"></div></div>
    <p id="ac-error" class="ac-alert" role="alert" hidden></p>
    ${s.demo ? `<div class="wb-intro"><b>${tr('离线演示', 'Offline demo')}</b>${tr('两张需求会修改同一行相机代码。第一份自动检查并合入，另一份生成合并需求。分派合并需求后，回到看板验收成果。演示只用临时工程，不启动模型或 UE。', 'Two tickets change the same line of camera code. The first change is checked and merged automatically. The second creates a merge ticket. Dispatch it, then review the results on the board. This demo uses a temporary project with no live model or UE.')}</div>` : ''}
    <div id="ac-summary"></div>
    <section id="workbench" hidden></section>
    <div class="ac-grid" hidden>
      <aside class="ac-card" id="ac-jobs"></aside>
      <section class="ac-card" id="ac-current">
        <div id="ac-info"></div>
        <div id="ac-events" role="log" aria-label="${tr('执行时间线', 'Job timeline')}" tabindex="0"></div>
        <div id="ac-controls"></div>
      </section>
    </div>`;
  const events = $('#ac-events');
  events.addEventListener('scroll', () => events.classList.toggle('ac-scrolled', events.scrollTop > 8));
  syncCenter();
}

function meter(label, glyph, used, limit) {
  return `<div class="ac-meter">
    <span>${icon(glyph, 17)}${label}</span>
    <b class="${used > limit ? 'ac-over' : ''}">${used}<small> / ${limit}</small></b>
    <div class="${limit > 16 ? 'ac-dense' : ''}">${Array.from({ length: limit }, (_, i) => `<i class="${i < used ? 'ac-lit' : ''}"></i>`).join('')}</div>
  </div>`;
}
function slotList(project, slots, active) {
  if (!Array.isArray(slots) || !active) return '';
  const other = active - slots.length;
  return `<div class="ac-slots" role="group" aria-label="${tr('Agent 名额占用', 'Agent slot usage')}">
    <span>${tr('预留名额', 'Reserved slots')}</span>
    ${slots.map(slot => {
      const local = slot.project === project;
      const [label, color] = slotStage(slot.stage);
      const action = ['running', 'resources', 'held'].includes(slot.stage) ? 'ac-open' : 'ac-work';
      const text = (local ? '' : projectLabel(slot.projectName) + ' · ') + ticketNo(slot.ticket) + ' ' + ticketText(slot.title);
      const content = `<b>${esc(text)}</b><span class="ac-tag ${color}">${label}</span>`;
      const attrs = `class="ac-slot" data-stage="${esc(slot.stage)}" title="${esc(text)}"`;
      if (!local) return `<span ${attrs}>${content}</span>`;
      return `<button type="button" ${attrs} data-do="${action}" data-id="${slot.ticket}">${content}
        ${slot.stage === 'buildFailed' ? tr('查看并重试', 'Review & retry') : ''}${icon('ChevronRight', 14)}</button>`;
    }).join('')}
    ${other > 0 ? `<span>${tr(`其他执行任务或手动接单 · ${other}`, `Other jobs or manual claims · ${other}`)}</span>` : ''}
  </div>`;
}
function ticketLink(id) {
  const job = data.jobs.find(j => j.ticket === id);
  if (job) return button(showWork ? 'open' : 'select', ticketNo(id), '', 'link', showWork ? id : job.id);
  if (s.tickets.some(t => t.id === id)) return `<button class="link" data-do="detail" data-id="${id}">${ticketNo(id)}</button>`;
  return esc(ticketNo(id));
}
function lockList(label, locks) {
  return `<details class="ac-locks">
    <summary>${label} · ${locks.length}</summary>
    <div>${locks.map(({ ticket, path }) => `<div>${ticketLink(ticket)} ${esc(path)}</div>`).join('')}</div>
  </details>`;
}
function usage({ physical, buildTicket, laneTicket, assetLocks }) {
  if (physical == null) return '';
  const owner = id => id ? ticketLink(id) : tr('空闲', 'Idle');
  return `<div class="ac-usage ac-strip">
    <span>${tr('实际执行', 'Running')} <b>${physical}</b></span>
    <span>${tr('Agent 编译', 'Agent build')} ${owner(buildTicket)}</span>
    <span>${tr('验证与合入', 'Verify & merge')} ${owner(laneTicket)}</span>
    ${assetLocks?.length ? lockList(tr('本项目资产锁', 'Project asset locks'), assetLocks) : ''}
  </div>`;
}
function summary({ project, settings, providers, paused, reason, active, limit, ueActive, ueLimit, manual, agentSlots, uncertainWrites = [] }) {
  const { mode, cwd, provider } = settings;
  const channel = channelLabel(settings);
  const platform = providers.find(p => p.id === provider)?.name || provider;
  const preferences = settings.model || settings.effort
    ? ` · ${tr('模型偏好', 'Model preference')} · ${esc(platform)} / ${modelLine(settings)}` : '';
  const pausedProviders = providers.filter(p => p.paused && (!paused || p.paused !== reason));
  render('#ac-status', `<span class="ac-tag ${paused ? 'gray' : 'teal'}">${paused ? tr('调度暂停', 'Paused') : tr('调度开启', 'Enabled')}</span>`);
  render('#ac-tools', (settings.isolated ? button('work', showWork ? tr('执行队列', 'Job queue') : tr('工程与版本', 'Project & versions'), showWork ? 'List' : 'GitBranch') : '') + button('settings', tr('执行设置', 'Settings'), 'Settings2')
    + (paused ? button('start', tr('开启调度', 'Start scheduler'), 'Play') : button('pause', tr('暂停调度', 'Pause scheduler'), 'Pause'))
    + button('dispatch', tr('分派任务', 'Dispatch'), 'Plus', 'primary'));
  return `<section class="ac-summary ac-card">
    <div class="ac-profile">
      <span class="ac-icon">${icon('Workflow', 22)}</span>
      <div><b>${modeName(mode)}</b><span> · ${esc(s.demo ? tr('离线演示', 'Offline demo') : engineTitle(settings))}${preferences}</span>
        <div title="${esc(cwd)}">${esc(cwd || tr('请在执行设置中指定工程目录', 'Set your project folder in Settings'))}</div>
      </div>
    </div>
    ${meter(tr('全局 Agent', 'All agents'), 'Bot', active, limit)}
    ${meter(channel[0].toUpperCase() + channel.slice(1), 'MonitorPlay', ueActive, ueLimit)}
    ${usage(data)}
    ${slotList(project, agentSlots, active)}
  </section>
  ${reason ? `<p class="ac-alert">${icon('CircleAlert')}${esc(message(reason))}</p>` : ''}
  ${uncertainWrites.map(w => `<p class="ac-alert">${icon('CircleAlert')}${w.kind === 'build'
    ? tr('无法确认主工程编译已退出', 'Main build may still be running')
    : tr('无法确认可写对话已退出', 'Chat may still be writing')} #${w.source}
    <button class="control" data-do="ac-release-write" data-id="${w.id}">${tr('核对并释放写入占用', 'Review write lock')}</button></p>`).join('')}
  ${pausedProviders.length ? `<p class="ac-alert">${icon('CircleAlert')}${pausedProviders.map(p =>
    esc(p.name) + ' · ' + esc(message(p.paused))).join('<br>')}<br>${tr('处理后重新开启调度可重试暂停的平台。', 'Resolve the issue, then restart scheduling to retry paused providers.')}</p>` : ''}
  ${manual.length ? `<div class="ac-manual"><b>${icon('UserRound')}${tr('手动接单', 'Manual claims')}</b>
    ${manual.map(t => `<button class="link" data-do="detail" data-id="${t.id}">${ticketNo(t.id)} ${esc(actorLabel(t.agent))}</button>
      ${t.expired ? `<button class="control" data-do="ac-release-expired" data-id="${t.id}" data-revision="${t.revision}">${tr('接单超时，确认释放', 'Expired claim · Review release')}</button>` : ''}`).join('')}
    <span>${cwd ? tr(`手动任务按独占工程和${channel}处理。`, `Manual claims reserve the entire project and the ${channel}.`) : tr('未配置工程，手动任务不计入全局资源调度。', 'Manual claims do not reserve resources until a project folder is set.')}</span></div>` : ''}`;
}

function jobRow(job) {
  return `<button class="ac-job" data-do="ac-select" data-id="${job.id}" aria-pressed="${job.id === selection}">
    <span>${priority(job.priority)}<span class="num">${ticketNo(job.ticket)}</span>${jobLabel(job)}</span>
    <b>${esc(ticketText(job.title))}</b>
    <span>${avatar(job.provider)} ${esc(job.provider)} · ${job.kind === 'once' ? tr('单次', 'One-off') : tr('自动', 'Auto')}${job.mcpPort ? ` · MCP ${esc(job.mcpPort)}` : ''}<time>${when(job.createdAt)}</time></span>
  </button>`;
}

function queue({ jobs, available }) {
  const current = jobs.filter(inQueue).sort((a, b) =>
    Number(a.status === 'queued') - Number(b.status === 'queued') ||
    Number(a.kind === 'auto') - Number(b.kind === 'auto') ||
    a.priority.localeCompare(b.priority) || a.id - b.id);
  const history = jobs.filter(j => !inQueue(j));
  return `<div class="ac-section">${tr('调度队列', 'Job queue')} <span class="number">${current.length}</span></div>
    ${current.map(jobRow).join('') || `<p class="ac-hint">${tr('暂无排队或执行中的任务', 'No queued or running jobs')}</p>`}
    ${history.length ? `<div class="ac-section">${tr('最近记录', 'Recent activity')} <span class="number">${history.length}</span></div>
      ${history.map(jobRow).join('')}` : `<div class="ac-section">${tr('可分派需求', 'Available tickets')} <span class="number">${available.length}</span></div>
      ${available.slice(0, 8).map(t => `<button class="ac-pick" title="${tr('分派任务', 'Dispatch')}" data-do="ac-dispatch" data-id="${t.id}">
        ${priority(t.priority)}<span class="num">${ticketNo(t.id)}</span><b>${esc(ticketText(t.title))}</b>${icon('ChevronRight', 15)}
      </button>`).join('') || `<p class="ac-hint">${tr('暂无可分派的需求', 'No available tickets')}</p>`}`}`;
}

function conversation(link) {
  if (!link || !/^(?:https:\/\/|codex:\/\/threads\/[0-9a-f-]{36}$)/i.test(link)) return '';
  return `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${icon('ExternalLink', 14)}${tr('查看会话', 'Open session')}</a>`;
}

function scopeLine(label, glyph, scope, empty) {
  const values = scope.exclusive ? [tr('整个工程', 'Entire project')] : [...scope.paths];
  if (!values.length) values.push(empty);
  if (scope.ue) values.push(channelLabel(scope.engineProfile ? scope : data.settings));
  if (scope.mcpPort) values.push(tr('MCP 端口 ', 'MCP port ') + scope.mcpPort);
  if (scope.building) values.push(tr('持有编译名额', 'Build slot reserved'));
  return `<div class="ac-strip ac-resources">
    <span>${icon(glyph, 15)}${label}</span>
    ${values.map(value => `<span>${esc(value)}</span>`).join('')}
  </div>`;
}

function resources(job) {
  if (!live(job) && slotFor(job)) return `<div class="ac-strip">${tr('执行已结束，交付仍保留一个 Agent 名额。', 'Execution ended. This delivery still holds an agent slot.')}</div>`;
  if (!job.dynamic) {
    const label = !live(job) ? tr('执行范围', 'Scope') : job.status === 'queued' ? tr('预设范围', 'Planned scope') : tr('整单持有', 'Reserved for this job');
    return scopeLine(label, 'FolderLock', job, tr('整个工程', 'Entire project'));
  }
  if (!live(job)) return `<div class="ac-strip">${tr('按阶段申请 · 已结束', 'Per-phase access · Finished')}</div>`;
  if (job.status === 'queued') return `<div class="ac-strip">${tr('按阶段申请 · 启动后先只读分析', 'Per-phase access · Starts read-only')}</div>`;
  const current = scopeLine(tr('当前持有', 'Reserved'), 'FolderLock', job, job.status === 'held' && !occupied(job) ? tr('无', 'None') : tr('工程只读', 'Read-only'));
  if (!waiting(job)) return current;
  return `${current}<div class="ac-waiting">
    ${scopeLine(tr('正在申请', 'Requested'), 'Clock3', job.request, tr('工程只读', 'Read-only'))}
    ${job.request.reason && !job.request.replan ? `<p>${esc(job.request.reason)}</p>` : ''}
    ${job.reason ? `<p><b>${esc(message(job.reason))}</b></p>` : ''}
  </div>`;
}

function dependencies(job) {
  const { repairOf, dependsOn, waitingFor, waitCycle, assetLocks } = job;
  const lines = [];
  if (repairOf) lines.push(`${tr('原需求', 'Original ticket')} ${ticketLink(repairOf)} · ${tr('仅可借用原需求已有的资产锁，其他资产仍需单独申请。', 'Only existing locks from the original ticket can be borrowed. Request other assets separately.')}`);
  if (dependsOn?.length) lines.push(`${tr('前置需求', 'Prerequisites')} ${dependsOn.map(ticketLink).join(' ')}`);
  if (waitingFor?.length) lines.push(`<b>${tr('正在等待', 'Waiting for')} ${waitingFor.map(ticketLink).join(' ')}</b>`);
  if (assetLocks?.length) {
    const locks = data.assetLocks?.filter(lock => lock.ticket === job.ticket || lock.ticket === repairOf)
      ?? assetLocks.map(path => ({ ticket: job.ticket, path }));
    lines.push(lockList(tr('资产锁与持有人', 'Asset locks and owners'), locks));
  }
  if (live(job) && waitCycle?.length) {
    const next = job.status === 'held'
      ? tr('请核对各方持有的资产。继续执行时可补充说明，缩小本阶段申请范围，先提交能独立完成的修改。', 'Check the assets held by each ticket. Resume with instructions to narrow the request and submit independent changes first.')
      : tr('系统已撤回最后一份申请，保留已有修改和资产锁，由原会话只读重新规划一次。', 'The latest request was withdrawn. Edits and locks are preserved while the original session replans once in read-only mode.');
    lines.push(`<div class="ac-waiting"><b>${tr('循环等待', 'Wait cycle')} ${waitCycle.map(ticketLink).join(' → ')}</b><p>${next}</p></div>`);
  }
  return lines.length ? `<div class="ac-strip ac-dependencies">${lines.map(line => `<div>${line}</div>`).join('')}</div>` : '';
}

function standardLabel({ name, path, version }) {
  const [ns, size] = version.split(':');
  const updated = new Date(Number(ns) / 1e6).toLocaleString(en ? 'en-US' : 'zh-CN');
  return `<span title="${esc(path)} · ${esc(updated)} · ${esc(size)} ${tr('字节', 'bytes')}">${esc(categoryLabel(name))}</span>`;
}

function details(job) {
  if (!job) {
    const configured = !!data.settings.cwd;
    return `<div class="ac-empty">${avatar('Quest')}
      <h2>${configured ? tr('选择需求，开始分派', 'Choose a ticket to dispatch') : tr('先连接你的游戏工程', 'Connect your game project')}</h2>
      <p>${tr('只有明确分派的需求才会进入调度队列。', 'Only dispatched tickets enter the queue.')}<br>${tr('普通需求仍可由你或其他 Agent 手动接单。', 'You or another agent can still claim open tickets manually.')}</p>
      ${!configured ? button('settings', tr('设置工程目录', 'Set project folder'), 'FolderOpen')
        : data.available.length ? button('dispatch', tr('选择需求', 'Choose ticket'), 'ListPlus')
          : `<button data-do="new" class="control">${icon('Plus')}${tr('新建需求', 'New ticket')}</button>`}
      </div>`;
  }
  const phaseName = job.phase ? tr('执行阶段 ', 'Phase ') + esc(job.phase) : tr('只读分析', 'Read-only analysis');
  const phase = job.dynamic && live(job) && job.status !== 'queued'
    ? `<span class="ac-phase">${phaseName}${waiting(job) ? tr('已结束', ' complete') : ''}</span>`
    : '';
  return `<div class="ac-detail">
    <div class="ac-strip">${jobLabel(job)}<span>${esc(job.provider)} / ${modelLine(job)}</span>
      ${job.resumeFrom ? `<span class="ac-tag violet" title="${tr('来自执行记录', 'From job')} #${job.resumeFrom}">${tr('继续上次会话', 'Resume session')}</span>` : ''}
      ${job.isolated ? button('work', tr('查看版本', 'View version'), 'GitBranch', 'link', job.ticket) : ''}
      ${conversation(job.link)}</div>
    <button data-do="detail" data-id="${job.ticket}" title="${tr('查看需求', 'View ticket')}">${jobTitle(job)} ${icon('ChevronRight')}</button>
    ${job.standards?.length ? `<div class="ac-strip ac-resources ac-standards">
      <span>${icon('BookOpen', 15)}${tr('制作标准', 'Production standards')}</span>
      ${job.standards.map(standardLabel).join('')}
    </div>` : ''}
    <div class="ac-phase-info">${phase}<div>${resources(job)}</div></div>
    ${dependencies(job)}
    ${job.reason && !waiting(job) && job.status !== 'review' ? `<p class="ac-alert">${esc(message(job.reason))}</p>` : ''}
  </div><div class="ac-section">${icon('Activity', 16)}${tr('执行时间线', 'Job timeline')} <small>${tr('更新于', 'Updated')} ${when(job.updatedAt)}</small></div>`;
}
function controls(job) {
  if (!job) return '';
  const actions = [];
  const slot = slotFor(job);
  if (slot && !live(job)) {
    const failed = slot.stage === 'buildFailed';
    actions.push(button('work', failed ? tr('查看并重试主工程编译', 'Review and retry main build') : tr('查看交付', 'View delivery'), failed ? 'RefreshCw' : 'GitBranch', 'primary', slot.ticket, failed ? '' : 'wb-view'));
  }
  if (job.status === 'queued') actions.push(button('cancel', tr('取消排队', 'Remove from queue'), 'X', 'control', job.id));
  if (job.canStop) actions.push(waiting(job)
    ? button('withdraw', tr('撤回申请', 'Withdraw request'), 'X', 'control', job.id)
    : button('stop', tr('停止执行', 'Stop job'), 'Square', 'control', job.id));
  if (job.canSteer && !waiting(job)) actions.push(button('steer', tr('追加指令', 'Send instructions'), 'Send', 'primary', job.id));
  if (job.status === 'held') actions.push(button('handoff', tr('移交接管', 'Hand off'), 'UserRound', 'control', job.id));
  if (job.canSync === true) actions.push(button('sync-resume', tr('安全同步并恢复', 'Sync safely and resume'), 'RefreshCw', 'control', job.id));
  if (resolvable(job)) actions.push(button('resolve-sync', tr('解决冲突并恢复', 'Resolve conflicts and resume'), 'GitMerge', 'primary', job.id));
  if (job.canResume) actions.push(button('resume', tr('继续执行', 'Resume'), 'Play', resolvable(job) ? 'control' : 'primary', job.id));
  const hint = {
    held: slot ? tr('仍保留 Agent 名额和已有资源锁。核对现场后可继续执行或移交接管。', 'This job still holds its agent slot and existing locks. Check the workspace before resuming or handing it off.')
      : occupied(job) || job.assetLocks?.length ? tr('请核对保留的资源，再继续执行或移交。', 'Review retained resources before resuming or handing off.') : tr(`当前未占用写入范围或${channelLabel(data.settings)}。`, `No write access or ${channelLabel(data.settings)} reserved.`),
    stopping: tr('正在等待执行进程停止…', 'Waiting for the worker to stop…'),
    running: waiting(job) ? tr('资源可用后自动继续。撤回申请会暂停任务，保留已有资产锁。', 'Resumes when resources are available. Withdrawing pauses the job and keeps existing asset locks.')
      : job.canSteer ? tr('请在这里追加指令。', 'Send further instructions here.') : tr('当前会话暂不支持追加指令。', 'This session cannot receive further instructions.'),
    queued: pendingDependency(job) ? tr('等待期间不占名额。请分派尚未入队的前置需求，并确认合入和所需编译成功。', 'No slot reserved while waiting. Dispatch any open prerequisites and check that merges and required builds succeed.')
      : data.paused ? tr('调度暂停，开启后按资源可用情况执行。', 'The scheduler is paused. Once enabled, jobs start as resources become available.') : tr('资源可用时开始执行。', 'The job will start when resources are available.'),
  }[job.status];
  return `<div class="ac-actions">${hint ? `<span>${hint}</span>` : ''}
    ${actions.join('') || (!hint ? `<button class="control" data-do="detail" data-id="${job.ticket}">${tr('查看需求', 'View ticket')}${icon('ArrowRight')}</button>` : '')}</div>`;
}

const kinds = {
  start: tr('启动', 'Start'), message: 'Agent', tool: tr('工具', 'Tool'), steer: tr('追加指令', 'Send instructions'), status: tr('状态', 'Status'), error: tr('错误', 'Error'),
  result: tr('完成说明', 'Summary'), verification: tr('验证结果', 'Verification'), resource: tr('资源', 'Resources'), resume: tr('恢复', 'Resume'), interrupt: tr('中断', 'Interrupt'), progress: tr('进度', 'Progress'), user: tr('用户', 'User'),
};
function eventText(kind, text) {
  if (kind === 'status' && Object.hasOwn(states, text)) return states[text][0];
  return ['status', 'error', 'resource', 'start', 'tool'].includes(kind) ? message(text) : text;
}
function timeline(events) {
  const node = $('#ac-events');
  const follow = node.scrollHeight - node.scrollTop - node.clientHeight < 36;
  render('#ac-events', events.map(({ time, kind, text }) => `<article class="${kind === 'error' ? 'ac-fault' : kind === 'resource' ? 'ac-resource-event' : ''}">
      <time title="${when(time)}">${new Date(time).toLocaleTimeString(en ? 'en-US' : 'zh-CN', { hour12: false })}</time>
      <div><b>${esc(Object.hasOwn(kinds, kind) ? kinds[kind] : kind)}</b><p>${esc(eventText(kind, text))}</p></div></article>`).join('')
    || `<p class="ac-hint">${tr('等待执行事件…', 'Waiting for job events…')}</p>`);
  if (follow) node.scrollTop = node.scrollHeight;
}

export async function syncCenter() {
  if (center.hidden || document.hidden) return;
  const current = ++sequence;
  polling = true;
  try {
    const result = await snapshot();
    if (current !== sequence || s.project !== result.project) return;
    data = result;
    if (!result.settings.isolated) showWork = false;
    render('#ac-summary', summary(data));
    $('.ac-grid').hidden = showWork;
    $('#workbench').hidden = !showWork;
    if (showWork) {
      await syncWork(result);
      if (current === sequence) $('#ac-error').hidden = true;
      return;
    }
    const job = data.jobs.find(j => j.ticket === targetTicket)
      || data.jobs.find(j => j.id === selection) || data.jobs.find(inQueue) || data.jobs[0];
    targetTicket = undefined;
    selection = job?.id;
    render('#ac-jobs', queue(data));
    render('#ac-info', details(job));
    render('#ac-controls', controls(job));
    $('.ac-grid').hidden = false;
    const node = $('#ac-events');
    node.hidden = !job;
    if (job) {
      if (node.dataset.job !== String(job.id)) {
        render('#ac-events', '');
        node.dataset.job = job.id;
      }
      const { events } = await request('/jobs/' + job.id);
      if (current !== sequence) return;
      timeline(events);
    }
    $('#ac-error').hidden = true;
  } catch (err) {
    if (current !== sequence) return;
    $('#ac-error').textContent = tr('无法同步控制中心。', 'Could not sync the agent center. ') + err.message;
    $('#ac-error').hidden = false;
  } finally {
    if (current === sequence) polling = false;
  }
}
setInterval(() => { if (!polling) syncCenter(); }, 2000);

function prompt(action, title, content, submit) {
  show(title, `<form class="content ac-form" data-kind="ac-${action}" data-project="${s.project}">
    ${content}<div class="actions"><button class="control" type="button" data-do="close">${tr('取消', 'Cancel')}</button>
    <button class="primary">${submit}${prompts[action] ? help('ac-' + action) : ''}</button></div></form>`);
  return panel.querySelector('form');
}

function modelFields(cfg, job = false) {
  return `<div class="fields ac-models">
    <label>${job ? tr('本次模型', 'Job model') : tr('默认模型', 'Default model')}<select name="model" disabled><option>${esc(cfg.model || tr('平台默认', 'Provider default'))}</option></select></label>
    <label>${job ? tr('本次思考深度', 'Job reasoning effort') : tr('默认思考深度', 'Default reasoning effort')}<select name="effort" disabled><option>${esc(effortLabel(cfg.effort))}</option></select></label>
  </div>
  <div class="ac-catalog" role="status"><span></span><button type="button" class="link" hidden>${tr('重新获取', 'Retry')}</button></div>`;
}

function ready(form, field, ok) {
  form[field] = ok;
  form.querySelector('.primary').disabled = !form._catalogReady || form._briefReady === false;
}

// Omit inherited fields in JSON. An explicit empty string selects the platform default.
function selected(field) {
  return field.selectedOptions[0].hasAttribute('data-inherit') ? undefined : field.value;
}

function bindModels(form, cfg, override = false) {
  const { provider, cwd, model, effort } = form.elements;
  const note = form.querySelector('.ac-catalog span');
  const retry = form.querySelector('.ac-catalog button');
  let catalog, generation = 0, timer;
  let preferredModel, preferredEffort;
  const sameProvider = () => provider.value === cfg.provider;

  function fill(field, items, platform, project, preferred) {
    const find = id => items.find(item => item.id === id);
    const label = (source, id) => id ? `${source} · ${find(id)?.name || id}` : source;
    const requested = preferred ?? project;
    const fallback = requested && !find(requested);
    const chosen = fallback ? '' : preferred;
    field.replaceChildren();
    const inherit = override && sameProvider();
    if (inherit && (!project || find(project))) {
      const option = new Option(label(tr('项目默认', 'Project default'), project || platform));
      option.dataset.inherit = '';
      field.add(option);
    }
    if (!inherit || project || chosen === '') {
      field.add(new Option(label(tr('平台默认', 'Provider default'), platform), '', false, chosen === ''));
    }
    for (const item of items) field.add(new Option(item.name || item.id, item.id, false, chosen === item.id));
    field.disabled = field.options.length === 1;
    field.title = field.selectedOptions[0].text;
    return fallback;
  }

  function update() {
    const { models, defaultModel, defaultEffort } = catalog;
    // Model IDs and effort levels are meaningful only within the selected provider.
    const defaults = sameProvider() ? cfg : { model: '', effort: '' };
    const modelChanged = fill(model, models, defaultModel, defaults.model, preferredModel);
    const id = (selected(model) ?? defaults.model) || defaultModel;
    const current = models.find(m => m.id === id);
    const fallback = (id === defaultModel && defaultEffort) || current?.defaultEffort || '';
    const effortChanged = fill(effort, current?.efforts || [], fallback, defaults.effort, preferredEffort);
    form._resolved = { model: id || '', effort: (selected(effort) ?? defaults.effort) || fallback };
    const previous = preferredEffort ?? defaults.effort;
    const name = models.flatMap(m => m.efforts).find(e => e.id === previous)?.name || effortLabel(previous);
    note.textContent = [
      modelChanged && tr('原模型已不可用，已切换到平台默认模型。', 'The original model is unavailable. Switched to the provider default.'),
      effortChanged && tr(`所选模型不支持「${name}」，已切换到平台默认深度。`, `This model does not support “${name}”. Switched to the provider default.`),
      !models.length && tr('该平台仅提供默认设置。', 'This provider only offers default settings.'),
    ].filter(Boolean).join(en ? ' ' : '');
  }

  function reload(delay = 0) {
    const current = ++generation;
    clearTimeout(timer);
    form._keepModel = false;
    ready(form, '_catalogReady', false);
    model.disabled = effort.disabled = retry.hidden = true;
    if (!provider.value) {
      note.textContent = tr('原平台已不可用，请重新选择 Agent 平台。', 'The original provider is unavailable. Select another agent provider.');
      return;
    }
    note.textContent = tr('正在获取可用模型与思考深度…', 'Loading models and reasoning options…');
    timer = setTimeout(async () => {
      if (!form.isConnected) return;
      try {
        const result = await request('/catalog', {
          project: Number(form.dataset.project), provider: provider.value, cwd: cwd?.value.trim() ?? cfg.cwd,
        });
        if (!form.isConnected || current !== generation) return;
        catalog = result;
        update();
        ready(form, '_catalogReady', true);
      } catch (error) {
        if (!form.isConnected || current !== generation) return;
        note.textContent = tr('无法获取可用模型。', 'Could not load models. ') + error.message;
        retry.hidden = false;
        // Keep project setup usable without the local model CLI. Dispatch always needs a fresh catalog.
        if (!override && sameProvider()) {
          note.textContent += tr(' 可保留原模型偏好并保存工程设置。', ' You can save project settings and keep existing model preferences.');
          form._keepModel = true;
          ready(form, '_catalogReady', true);
        }
      }
    }, delay);
  }

  model.addEventListener('change', () => { preferredModel = selected(model); update(); });
  effort.addEventListener('change', () => { preferredEffort = selected(effort); update(); });
  retry.addEventListener('click', () => reload());
  function reset() {
    preferredModel = sameProvider() ? (override ? undefined : cfg.model) : '';
    preferredEffort = sameProvider() ? (override ? undefined : cfg.effort) : '';
    model.replaceChildren(new Option(sameProvider() && cfg.model || tr('平台默认', 'Provider default')));
    effort.replaceChildren(new Option(effortLabel(sameProvider() ? cfg.effort : '')));
    reload();
  }
  provider.addEventListener('change', reset);
  cwd?.addEventListener('input', () => reload(300));
  if (!override) reset();
}

// Global limits have their own form so project validation, model lookup and
// a running job cannot block a capacity change or submit project edits.
function limitsForm(projectForm, { project, limit, ueCapacity, agentSlots }) {
  if (ueCapacity == null) {
    projectForm.insertAdjacentHTML('beforebegin', `<p class="ac-alert">${tr('当前服务暂不支持调整并发上限。任务结束后重启 QuestBoard 即可启用。', 'This server does not support adjustable limits. Restart QuestBoard after jobs finish to enable them.')}</p>`);
    return;
  }
  projectForm.insertAdjacentHTML('beforebegin', `<form class="content ac-form ac-limits" data-kind="ac-limits" data-project="${project}" aria-labelledby="ac-limits-title">
    <div class="context"><b id="ac-limits-title">${icon('Workflow')}${tr('全局并发上限', 'Concurrency limits')}</b>${tr('本看板所有项目', 'All projects on this board')}</div>
    <div class="fields">
      <label>${tr('并发 Agent', 'Agent slots')} <small>1–32</small>
        <input name="limit" type="number" inputmode="numeric" required min="1" max="32" step="1" value="${limit}"></label>
      <label>${tr('UE 通道', 'UE slots')} <small>1–16</small>
        <input name="ueLimit" type="number" inputmode="numeric" required min="1" max="16" step="1" value="${ueCapacity}"></label>
    </div>
    ${Array.isArray(agentSlots) ? `<p>${tr('新派发的独立工作区任务从首次启动到合入及所需的主工程编译成功，持续占用一个 Agent 名额。等待资源或编译失败时保留，人工验收不占用。名额已满时，阻塞交付所需的前置任务可用空闲执行容量，实际并发仍受上限约束。', 'New isolated jobs hold one slot through merge and any required main build. Resource waits and build failures keep the slot. Manual acceptance uses none. Prerequisites of blocked jobs can use idle capacity even when all slots are reserved. The running limit still applies.')}</p>` : ''}
    <p>${tr('只有独立工作区中的 Unreal Engine 任务可并行使用 UE 通道。调低上限只影响后续分配，当前任务继续运行。', 'Only Unreal Engine jobs in isolated workspaces can use UE slots in parallel. Lower limits apply to new allocations. Running jobs continue.')}</p>
    <div class="ac-actions"><span role="status"></span><button type="submit" class="control">${tr('保存并发上限', 'Save limits')}</button></div>
  </form>`);
  const form = projectForm.previousElementSibling;
  form._previous = { limit, ueLimit: ueCapacity };
  form.addEventListener('input', () => { form.querySelector('[role=status]').textContent = ''; });
}

// Keep retention independent of provider lookup, project edits and live jobs.
function retentionForm(projectForm, { project, retention }) {
  if (!retention) return;
  const { autoRecycle, retentionDays } = retention;
  projectForm.insertAdjacentHTML('beforebegin', `<form class="content ac-form ac-limits" data-kind="ac-retention" data-project="${project}" aria-labelledby="ac-retention-title">
    <div class="context"><b id="ac-retention-title">${icon('Archive')}${tr('历史工作区', 'Workspace retention')}</b>${esc(projectLabel())}</div>
    <div class="fields">
      <label class="ac-check"><input name="autoRecycle" type="checkbox" ${autoRecycle ? 'checked' : ''}>${tr('自动回收工作区', 'Recycle workspaces automatically')}</label>
      <label>${tr('验收后保留天数', 'Days after acceptance')} <small>0–3650</small>
        <input name="retentionDays" type="number" inputmode="numeric" required min="0" max="3650" step="1" value="${retentionDays}"></label>
    </div>
    <p>${tr('仅在项目空闲时回收已验收并合入的独立工作区。0 天表示不设等待期。保留分支和会话关联，遇到未知文件会跳过。可在「需求历史」逐个保留工作区。', 'Only accepted, merged workspaces are recycled when this project is idle. Set 0 for no waiting period. Branches and session links are kept. Unknown files block recycling. Pin workspaces in Ticket history to keep them.')}</p>
    <div class="ac-actions"><span role="status"></span><button type="submit" class="control">${tr('保存回收设置', 'Save retention')}</button></div>
  </form>`);
  const form = projectForm.previousElementSibling;
  form._previous = retention;
  form.addEventListener('input', () => { form.querySelector('[role=status]').textContent = ''; });
}

function settingsDialog(info, ticket) {
  const { settings: cfg, providers, jobs } = info;
  const currentEngine = cfg.engine || 'auto';
  const choices = [...engines.keys()];
  if (!engines.has(currentEngine)) choices.push(currentEngine);
  const currentProvider = providers.find(p => p.id === cfg.provider);
  const preferences = providers.length === 1 && currentProvider
    ? `<input type="hidden" name="provider" value="${esc(cfg.provider)}">`
    : `<label>${tr('模型偏好适用平台', 'Model preferences for')} <small>${tr('执行平台按需求选择', 'Choose the agent on each ticket')}</small>
        <select name="provider">${providerOptions(providers, cfg.provider)}</select></label>`;
  const form = prompt('settings', tr('执行设置', 'Settings'), `
    <div class="context">${icon('Gamepad2')}${esc(projectLabel())}</div>
    ${document.body.dataset.preview === 'true' && !s.demo ? `<p class="ac-alert">${tr('开发预览只应连接独立的工程副本。其他看板使用的工程、编辑器和缓存不受此处的锁保护。', 'Only connect a separate project copy in preview mode. Locks here do not cover projects, editors or caches used by other boards.')}</p>` : ''}
    <label>${tr('工程目录', 'Project folder')} <small>${tr('同级工程可填 ../工程名，其他目录填绝对路径', 'Use ../Project for a sibling or an absolute path elsewhere.')}</small>
      <input name="cwd" required autofocus placeholder="../Project" value="${esc(info.projectPath ?? cfg.cwd)}" autocomplete="off"></label>
    <label>${tr('制作标准目录', 'Standards folder')} <small>${tr('工程相对路径，留空使用默认目录', 'Relative to project root. Leave blank for the default.')}</small>
      <input name="standardsDir" value="${esc(cfg.standardsDir ?? 'docs/standards')}" placeholder="docs/standards" autocomplete="off">
    </label>
    <div class="ac-standard-status" role="status"></div>
    <div class="fields">
      <label>${tr('开发引擎', 'Game engine')}<select name="engine">${choices.map(id =>
        `<option value="${esc(id)}" ${currentEngine === id ? 'selected' : ''}>${esc(engineLabel(id))}</option>`).join('')}</select></label>
      <label>${tr('调度方式', 'Scheduling')}<select name="mode">
        <option value="manual">${tr('手动调度', 'Manual')}</option>
        <option value="hybrid" ${cfg.mode === 'hybrid' ? 'selected' : ''}>${tr('混合调度', 'Hybrid')}</option>
      </select></label>
    </div>
    <p>${tr('混合模式支持逐条授权进入自动队列，单次任务优先。新建需求不会自行启动。', 'In hybrid mode you approve each ticket for the automatic queue. One-off jobs take priority. New tickets never start on their own.')}</p>
    ${preferences}
    ${modelFields(cfg)}
    <div class="ac-plan ac-access">
      <label class="ac-check"><input type="checkbox" name="network" ${cfg.network ? 'checked' : ''}>${tr('允许执行命令联网', 'Allow network access for commands')}</label>
      <label class="ac-check"><input type="checkbox" name="gitCommit" ${cfg.gitCommit ? 'checked' : ''}>${tr('交付时由平台提交 Git', 'Commit changes to Git on delivery')} <small>${tr('限本任务列出的授权文件', 'Only authorized files listed by this job')}</small></label>
      <label class="ac-check"><input type="checkbox" name="isolated" ${cfg.isolated ? 'checked' : ''}>${tr('独立工作区', 'Isolated workspaces')} <small>${tr('每张需求使用单独的 Git 分支和工程目录', 'Each ticket uses a separate Git branch and folder')}</small></label>
      <p>${tr('Agent 从已提交版本开发。', 'Agents start from committed versions. ')}${info.autoIntegration == null ? tr('当前服务使用手动合入流程。', 'This service uses manual merges. ') : cfg.isolated && !info.autoIntegration ? tr('当前项目使用手动验证程序。', 'This project uses a manual validator. ') : tr('默认自动检查并合入本地正式分支，需求由你在看板验收。', 'By default, changes are checked and merged into the local target branch, then reviewed on the board. ')}${tr('需要本地 Git 代提交和足够磁盘空间。', 'Requires automatic local Git commits and sufficient disk space.')}</p>
      <label>${tr('执行通道附加可写目录', 'Additional writable folders')} <small>${tr('选填，只在占用通道的写入阶段授权', 'Optional. Write access only while holding the editor slot.')}</small>
        <textarea name="channelRoots" rows="2" placeholder="${tr('本机工具缓存的绝对路径，每行一个', 'Absolute paths to tool caches, one per line')}">${esc(cfg.channelRoots)}</textarea>
      </label>
    </div>
    <p class="ac-alert">${tr('仅连接可信工程。任务可使用模型额度，写入阶段可修改工程和临时文件。请勿授权敏感目录。', 'Only connect trusted projects. Jobs may use model credits and edit project or temporary files during write phases. Keep sensitive folders off the list.')}</p>`,
    ticket ? tr('保存并选择任务', 'Save and choose ticket') : tr('保存项目设置', 'Save project settings'));
  limitsForm(form, info);
  retentionForm(form, info);
  form._settings = cfg;
  form.elements.isolated.addEventListener('change', () => {
    if (form.elements.isolated.checked) form.elements.gitCommit.checked = true;
  });
  form.elements.gitCommit.addEventListener('change', () => {
    if (!form.elements.gitCommit.checked) form.elements.isolated.checked = false;
  });
  previewStandards(form);
  form.elements.cwd.addEventListener('change', () => {
    if (![cfg.cwd, info.projectPath].includes(form.elements.cwd.value.trim())) form.elements.channelRoots.value = '';
  });
  if (ticket) form.dataset.ticket = ticket;
  if (jobs.some(live)) {
    form.querySelectorAll('input, select, textarea, .primary').forEach(el => el.disabled = true);
    form.querySelector('.context').insertAdjacentHTML('afterend', `<p class="ac-alert">${tr('项目设置已锁定。请先处理本项目中排队、执行中和待处理的任务。', 'Project settings are locked until queued, running and held jobs are resolved.')}</p>`);
  } else bindModels(form, cfg);
}

function showPrerequisites(form, entry, info) {
  const field = form.querySelector('#ac-prerequisites');
  const choices = entry.mayDepend && info.settings.isolated ? info.prerequisites.filter(t => t.id !== entry.id) : [];
  const previous = entry.dependsOn ?? [];
  const unavailable = previous.filter(id => !choices.some(t => t.id === id));
  field.hidden = !choices.length && !previous.length;
  field.open = !!previous.length;
  field.replaceChildren();
  if (field.hidden) return;
  const queued = new Set(info.jobs.filter(j => j.status === 'queued').map(j => j.ticket));
  field.innerHTML = `<summary>${tr('前置需求（选填）', 'Prerequisites (optional)')} <span></span></summary>
    <p>${tr('最多选 32 项。前置需求全部合入并通过所需编译后才会启动。未派发的前置需求需另行分派。', 'Select up to 32 tickets. This job waits until all have merged and passed required builds. Dispatch any open tickets separately.')}</p>
    ${previous.length ? `<p>${tr('已勾选上次交付的前置需求，可按本轮目标调整。', 'Prerequisites from the last delivery are selected. Adjust them for this round.')}</p>` : ''}
    <div>${unavailable.map(id => `<label class="ac-check">
      <input type="checkbox" name="dependsOn" value="${id}" checked><span>${ticketNo(id)} · ${tr('前置已不可用，请核对后取消勾选或恢复交付。', 'Unavailable. Check this prerequisite before clearing it or restoring its delivery.')}</span>
    </label>`).join('')}${choices.map(t => `<label class="ac-check">
      <input type="checkbox" name="dependsOn" value="${t.id}" ${previous.includes(t.id) ? 'checked' : ''}><span>${ticketNo(t.id)} · ${queued.has(t.id) ? states.queued[0] : statuses[t.status]?.[0] ?? esc(t.status)} · ${esc(ticketText(t.title))}</span>
    </label>`).join('')}</div>`;
  field.onchange = () => {
    const selected = [...field.querySelectorAll(':checked')];
    field.querySelector('summary span').textContent = selected.map(el => ticketNo(el.value)).join(' · ');
    for (const option of field.querySelectorAll('input:not(:checked)')) option.disabled = selected.length >= 32;
  };
  field.onchange();
}

function dispatchDialog(info, ticket) {
  const { available, settings: cfg, providers } = info;
  const channel = channelLabel(cfg);
  const integration = cfg.isolated
    ? info.autoIntegration ? tr('独立工作区 · 自动合入，人工验收', 'Isolated workspace · automatic merge, manual review') : tr('独立工作区 · 手动验证', 'Isolated workspace · manual verification')
    : cfg.gitCommit ? tr('平台提交 Git', 'Auto-commit in Git') : tr('不提交 Git', 'No Git commits');
  if (!cfg.cwd) return settingsDialog(info, ticket || available[0]?.id);
  if (!available.length || (ticket && !available.some(t => t.id === ticket))) {
    throw new Error(tr('没有可分派的需求，或这条需求已被领取。请刷新看板。', 'No tickets available, or this ticket was just claimed. Refresh the board.'));
  }
  const form = prompt('dispatch', tr('分派任务', 'Dispatch'), `
    <label>${tr('待接单需求', 'Open ticket')}<select name="ticket" autofocus>${available.map(t =>
      `<option value="${t.id}" data-revision="${t.revision}" ${ticket === t.id ? 'selected' : ''}>${ticketNo(t.id)} · ${t.priority} · ${esc(ticketText(t.title))}</option>`).join('')}</select></label>
    <div id="ac-brief"></div>
    <details id="ac-prerequisites" hidden></details>
    <div class="fields ac-dispatch-options">
      <label>${tr('Agent 平台', 'Agent provider')}<select name="provider" required>
        <option disabled hidden value="">${tr('请选择', 'Choose provider')}</option>${providerOptions(providers)}
      </select></label>
      <label>${tr('分派方式', 'Dispatch type')}<select name="kind"><option value="once" title="${tr('单次启动 · 优先安排', 'One-off · priority')}">${tr('单次优先', 'One-off priority')}</option>
        ${cfg.mode === 'hybrid' ? `<option value="auto" title="${tr('按优先级和入队顺序执行', 'By priority, then queue order')}">${tr('授权自动调度', 'Automatic')}</option>` : ''}
      </select></label>
      <label hidden>${tr('本次会话', 'Session')}<select name="resumeFrom" disabled>
        <option>${tr('继续上次会话', 'Resume session')}</option><option value="">${tr('新建会话', 'New session')}</option>
      </select></label>
    </div>
    ${modelFields(cfg, true)}
    <div class="standards" role="group" aria-label="${tr('本次制作标准', 'Standards for this job')}"></div>
    <div class="ac-plan">
      <div id="ac-automatic">
        <b>${icon('Workflow')}${tr('按阶段申请资源', 'Request resources per phase')}</b>
        <p>${tr(`Agent 先只读分析，再按需申请写入范围和${channel}。`, `Agents start read-only and request write access and the ${channel} as needed. `) +
          (cfg.isolated ? tr('代码可并行修改并由 Git 合并。二进制资产独占，已修改的资产跨阶段保留锁。', 'Code changes can run in parallel and merge through Git. Binary assets are exclusive. Modified assets stay locked across phases.')
            : tr('遇到冲突会等待，阶段正常结束后自动释放。', 'Agents wait for conflicts to clear and release resources when each phase ends normally.'))}</p>
      </div>
      ${cfg.isolated && Array.isArray(info.agentSlots) ? `<p>${tr('Agent 名额跨阶段保留，直到合入并完成所需的主工程编译。人工验收不占名额。', 'The agent slot stays reserved across phases until merge and any required main build succeed. Manual acceptance uses no slot.')}</p>` : ''}
      <label class="ac-check"><input type="checkbox" id="ac-manual" aria-controls="ac-scope">${tr('手动指定资源', 'Assign resources manually')} <small>${tr('适合已知风险的任务', 'For jobs with known risks')}</small></label>
      <b id="ac-full">${tr('当前平台仅支持整单分配资源', 'This provider reserves resources for the full job.')}</b>
      <fieldset id="ac-scope" hidden disabled>
        <label>${tr('写入范围', 'Write access')} <small>${tr('工程内的相对路径，每行一个，留空独占工程', 'Project-relative paths, one per line. Leave blank for exclusive access to the entire project.')}</small>
          <textarea name="paths" rows="2" placeholder="${ueChannel(cfg) ? 'Source/Gameplay&#10;Content/Characters' : 'Scripts&#10;docs'}"></textarea>
        </label>
        <label class="ac-check"><input type="checkbox" name="ue">${ueChannel(cfg) ? tr('需要 UE 执行通道', 'Reserve the UE slot') : tr('需要编辑器通道', 'Reserve the editor slot')}</label>
        <p>${tr(`任务全程占用指定资源。请覆盖所有可能修改的目录，涉及编译、编辑器或实机验证时请勾选${channel}。`, `These resources are reserved for the entire job. Include all folders that may change. Reserve the ${channel} for engine builds, editor use or runtime testing.`)}</p>
      </fieldset>
    </div>
    <div class="ac-approval"><b></b> · ${esc(cfg.cwd)}
      <p class="ac-provider-notice" hidden></p>
      <p><span class="ac-network"></span> · <span class="ac-integration"></span>${cfg.channelRoots ? tr(' · 已配置通道缓存目录', ' · Cache folders configured') : ''}</p>
      <p>${tr('分派即授权 Agent 使用模型额度并修改工程。', 'Dispatch authorizes this agent to use model credits and edit the project. ')}${info.paused ? tr('当前调度暂停，开启后开始执行。', 'The scheduler is paused. Enable it to start.') : tr('资源可用时即可执行。', 'The job starts as resources become available.')}</p>
    </div>`, tr('确认分派', 'Confirm dispatch'));
  form._settings = cfg;
  bindModels(form, cfg, true);
  const { ticket: field, provider, kind, resumeFrom: session } = form.elements;
  const explainKind = () => { kind.title = kind.selectedOptions[0].title; };
  explainKind();
  kind.addEventListener('change', explainKind);
  const manual = form.querySelector('#ac-manual');
  const scope = form.querySelector('#ac-scope');
  const setCategory = bindStandards(form, info.project);
  const ticketEntry = () => available.find(t => t.id === Number(field.value));
  const selectedProvider = () => providers.find(p => p.id === provider.value);

  function showScope() {
    const phases = selectedProvider()?.phases === true;
    const dynamic = phases && !manual.checked;
    scope.disabled = scope.hidden = dynamic;
    manual.closest('label').hidden = !phases;
    form.querySelector('#ac-full').hidden = phases;
    form.querySelector('#ac-automatic').hidden = !dynamic;
  }
  manual.addEventListener('change', showScope);
  provider.addEventListener('change', () => {
    const agent = selectedProvider();
    const entry = ticketEntry();
    // Session IDs are never transferable between providers or tickets.
    const source = agent?.resume && entry.resumeProvider === agent.id && entry.resumeFrom;
    session.closest('label').hidden = entry.resumeFrom === undefined;
    session.disabled = !source;
    session.options[0].value = source || '';
    session.selectedIndex = source ? 0 : 1;
    session.title = source ? `${tr('上次交付的执行记录', 'Previous delivery · Job')} #${source}` : tr('此平台没有可继续的上次会话', 'No session to resume on this provider');
    form.querySelector('.ac-approval b').textContent = agent?.name || tr('尚未选择 Agent 平台', 'Choose an agent provider');
    form.querySelector('.ac-network').textContent = cfg.network
      ? tr('允许联网', 'Network enabled') : tr('限制联网', 'Restricted network');
    const warning = form.querySelector('.ac-provider-notice');
    warning.textContent = [
      agent?.paused && message(agent.paused) + tr(' 本次分派将排队等候。', ' This job will wait in the queue.'),
      agent?.nativeTools && tr('使用平台原生工具。命令权限由本机和执行平台控制，请仅分派可信工程。', 'Native tools run under local and provider permissions. Dispatch only trusted projects.'),
      agent?.images === false && s.tickets.some(t => t.id === entry.id && t.imageCount) &&
        tr('此平台无法读取需求中的参考图。', 'This provider cannot view ticket images.'),
      agent?.extraRoots === false && cfg.channelRoots &&
        tr('此平台不支持附加可写目录，无法申请编辑器通道。', 'This provider cannot use the editor slot with extra writable folders.'),
    ].filter(Boolean).join(' ');
    warning.hidden = !warning.textContent;
    showScope();
  });

  async function brief() {
    const id = Number(field.value);
    const entry = ticketEntry();
    form.querySelector('.ac-integration').textContent = entry.historyDraft
      ? tr('冲突协调 · 复核全部差异，手动验证和合入', 'Conflict resolution · Review all changes, verify and merge manually') : integration;
    setCategory(entry.category);
    // Selecting a different ticket must never inherit the previous one's grants.
    showPrerequisites(form, entry, info);
    manual.checked = form.elements.ue.checked = false;
    form.elements.paths.value = '';
    provider.value = entry.provider || info.defaultProvider || providers[0]?.id || '';
    if (!selectedProvider()) provider.value = '';
    provider.dispatchEvent(new Event('change'));
    const revision = Number(field.selectedOptions[0].dataset.revision);
    const output = form.querySelector('#ac-brief');
    output.textContent = tr('正在获取需求…', 'Loading ticket…');
    ready(form, '_briefReady', false);
    try {
      const current = s.tickets.find(t => t.id === id && t.revision === revision) || await api('tickets/' + id);
      if (!form.isConnected || Number(field.value) !== id) return;
      if (current.revision !== revision) throw new Error(tr('需求已更新，请重新打开分派窗口。', 'Ticket changed. Reopen the dispatch window.'));
      output.textContent = [current.reopenReason && tr('本轮问题描述 · ', 'Current feedback · ') + current.reopenReason,
        (current.reopenReason ? tr('原需求描述 · ', 'Original request · ') : '') + ticketText(current.description),
        current.acceptance && tr('验收标准 · ', 'Acceptance criteria · ') + ticketText(current.acceptance),
        current.origin?.suggested.length && tr('建议前置需求（未自动设置） · ', 'Suggested prerequisites (not applied) · ') + current.origin.suggested.map(ticketNo).join(', '),
        current.imageCount && tr(`含 ${current.imageCount} 张图片`, `Images · ${current.imageCount}`)].filter(Boolean).join('\n');
      const suggested = current.origin?.suggested;
      if (suggested?.length) {
        const checks = [...form.querySelectorAll('[name=dependsOn]')].filter(el => suggested.includes(Number(el.value)));
        for (const el of checks) el.closest('label').insertAdjacentHTML('beforeend', '<small>' + tr('对话建议', 'Suggested in chat') + '</small>');
        if (checks.length) form.querySelector('#ac-prerequisites').open = true;
      }
      ready(form, '_briefReady', true);
    } catch (err) {
      if (Number(field.value) === id) output.textContent = err.message;
    }
  }
  field.addEventListener('change', brief);
  brief();
}

const prompts = {
    start: [tr('开启调度', 'Start scheduler'), tr('已分派的任务将按资源情况使用模型额度并修改工程。启用自动合入的项目会继续检查交付并合入本地正式分支。此操作影响所有项目。', 'Dispatched jobs can consume model credits and modify projects as resources become available. Projects with automatic merging will continue checking deliveries and merging into local target branches. This affects all projects.')],
    pause: [tr('暂停调度', 'Pause scheduler'), tr('暂停所有项目的新任务派发和后续自动合入。已经开始的操作会继续执行。', 'Pause new jobs and pending automatic merges for all projects. Operations already in progress will continue.')],
  cancel: [tr('取消排队', 'Remove from queue'), tr('取消这次执行授权，需求将可以重新分派。', 'Cancel this authorization so you can dispatch the ticket again.')],
  withdraw: [tr('撤回申请', 'Withdraw request'), tr('撤回当前资源申请并暂停任务。原会话和已有资产锁会保留。继续执行时可补充说明，缩小下一次申请范围。', 'Withdraw this resource request and pause the job. The session and existing asset locks are preserved. Resume with instructions to narrow the next request.')],
  stop: [tr('停止执行', 'Stop job'), tr('请求停止当前任务并取消未获批准的资源申请。中断时仍持有的资源会保留，请核对任务状态后再继续或移交。', 'Request a stop and cancel pending resource requests. Current reservations remain in place. Check the job before resuming or handing it off.')],
  handoff: [tr('移交接管', 'Hand off'), tr('请先确认外部执行已停止。移交会暂停所有项目的新派发，释放本轮资源并让需求回到待接单。存在关联交付时，请先在「工程与版本」处理。普通需求请手动领取后再开启调度。', 'Confirm that external work has stopped. Handing off pauses dispatch across projects, releases resources for this run and returns the ticket to the open queue. Resolve any linked delivery in Project & versions first. For an ordinary ticket, claim it manually before restarting the scheduler.')],
  steer: [tr('追加指令', 'Send instructions'), tr('追加内容会发送给当前执行中的 Agent。', 'These instructions will go to the running agent.')],
  resume: [tr('继续执行', 'Resume'), tr('将使用原会话继续工作，并消耗模型额度。', 'The same session will resume and use model credits.')],
  'sync-resume': [
    tr('安全同步并恢复', 'Sync safely and resume'),
    tr('请先关闭占用此工作区的编辑器和工具。系统会自动备份已登记的本地改动，将任务工作区同步到最新主线。双方都修改过的文本会尝试三方合并。', 'Close editors and tools using this workspace. QuestBoard backs up recorded local changes before updating the workspace to the latest target revision. It attempts a three-way merge for text edited on both sides.'),
    tr('同步不改写主线。冲突或检查失败时保留原会话和改动，任务保持暂停。只释放本轮预占且确认未修改的资产锁。', 'Sync leaves the target branch unchanged. Conflicts or failed checks leave the session on hold with its changes preserved. QuestBoard releases a new asset lock only if it verifies that the asset is unchanged.'),
    tr('同步成功后自动恢复原会话，正常消耗模型额度。请复核合并结果并重新验证。', 'A successful sync resumes the original session using model credits as usual. Review the merged changes and verify them again.'),
  ],
  'resolve-sync': [
    tr('解决冲突并恢复', 'Resolve conflicts and resume'),
    tr('请先关闭占用原工作区的工具。系统会备份本地改动，将主线和本地的冲突标记载入原工作区。', 'Close tools using the original workspace. QuestBoard will back up local changes and load conflict markers for the target and local revisions there.'),
    tr('原会话会使用模型额度协调双方改动，本阶段只允许写入下列文本文件。主线保持不变，解决后仍需正常交付和验证。', 'The original session uses model credits to reconcile both sets of changes. Only the text files below are writable in this phase. The target stays unchanged until normal delivery and verification.'),
  ],
};

export async function centerAction(btn) {
  if (btn.dataset.do.startsWith('wb-')) return workAction(btn);
  const action = btn.dataset.do.slice(3);
  const id = Number(btn.dataset.id);
  if (action === 'release-write') {
    const write = data?.uncertainWrites?.find(w => w.id === id);
    if (!write) throw new Error(tr('写入状态已变化，请刷新', 'Write status changed. Refresh the board.'));
    const form = prompt(action, (write.kind === 'build' ? tr('主工程编译', 'Main build') : tr('可写对话', 'Writable chat')) + ' #' + write.source,
      tr('请在本机检查并关闭原进程及其子进程。释放后，其他任务可立即写入此工程。', 'Check and close the original process and its children on this computer. Other jobs may write to the project immediately after release.'),
      tr('已确认停止，释放写入占用', 'Confirmed stopped, release write lock'));
    form._writeId = id;
    return;
  }
  if (action === 'release-expired') {
    const form = prompt(action, tr('释放超时接单', 'Release expired claim') + ' · ' + ticketNo(id),
      tr('请先确认原接单人和外部进程已停止写入。释放后，其他任务可立即使用工程。',
        'Check that the previous claimant and external processes have stopped writing. Other tasks may start immediately.'),
      tr('已确认停止，释放工程', 'Confirmed stopped, release project'));
    form._expired = { ticket: id, revision: Number(btn.dataset.revision), actor: s.user };
    return;
  }
  if (action === 'changes') return openCenter(true, undefined, true, 'changes');
  if (action === 'work' || action === 'history') {
    if (panel.open) panel.close();
    if (action === 'history') return openCenter(true, id, true, 'history');
    return openCenter(true, id || undefined, id ? true : !showWork);
  }
  if (action === 'open') {
    panel.close();
    return openCenter(true, id);
  }
  if (action === 'select') {
    selection = id;
    await syncCenter();
    if (innerWidth <= 800) $('#ac-current')?.scrollIntoView({ block: 'start' });
    return;
  }
  if (action === 'dispatch' || action === 'settings') {
    const source = panel.firstElementChild;
    const info = await snapshot();
    if (s.project !== info.project || panel.firstElementChild !== source || !btn.isConnected) return;
    if (action === 'settings') return settingsDialog(info);
    return dispatchDialog(info, id);
  }
  const job = id && data?.jobs.find(j => j.id === id);
  const resolve = action === 'resolve-sync';
  const sync = action === 'sync-resume' || resolve;
  if ((id && !job) || (resolve && !resolvable(job)) || (action === 'sync-resume' && job?.canSync !== true) || (action === 'withdraw' && !waiting(job))) {
    throw new Error(tr('任务已更新，请刷新', 'Job changed. Refresh the board.'));
  }
  const [title, ...notes] = prompts[action];
  const form = prompt(action, title,
    (job ? `<div class="context">${jobTitle(job)}</div>` : '') + notes.map(note => `<p>${esc(note)}</p>`).join('')
    + (resolve ? `<div class="ac-conflicts">${job.syncConflicts.map(path => `<div>${esc(path)}</div>`).join('')}</div>` : '')
    + (sync || action === 'resume' || action === 'steer' ?
      `<label>${tr('补充说明', 'Instructions')}${action === 'steer' ? '' : tr('（选填）', ' (optional)')}<textarea autofocus name="text" rows="4" maxlength="4000" ${action === 'steer' ? 'required' : ''}></textarea></label>` : ''),
    action === 'handoff' ? tr('已确认停止，释放资源', 'Release resources') : en ? title : '确认' + title);
  if (id) {
    form.dataset.job = id;
    form._controlRevision = job.controlRevision;
  }
  if (sync || action === 'withdraw') form._updatedAt = job.updatedAt;
}

export async function submitCenter(form, refresh) {
  if (form.dataset.kind === 'ac-work') {
    await submitWork(form);
    await Promise.all([refresh(true), syncCenter()]);
    return;
  }
  const action = form.dataset.kind.slice(3);
  const project = Number(form.dataset.project);
  if (s.project !== project) throw new Error(tr('当前项目已切换，请重新打开此窗口', 'Project changed. Reopen this window.'));
  const fields = new FormData(form);
  const body = { project, ...Object.fromEntries(fields) };
  if (form._expired) Object.assign(body, form._expired);
  if (form._writeId) Object.assign(body, { id: form._writeId, confirmed: true });
  if (action === 'limits' || action === 'retention') {
    const values = action === 'limits'
      ? { limit: Number(body.limit), ueLimit: Number(body.ueLimit) }
      : { autoRecycle: form.elements.autoRecycle.checked, retentionDays: Number(body.retentionDays) };
    await request('/' + action, { project, ...values, previous: form._previous });
    if (!form.isConnected || !panel.open || s.project !== project) return;
    form._previous = values;
    form.querySelector('[role=status]').textContent = action === 'limits'
      ? tr('已保存并发上限', 'Limits saved') : tr('已保存回收设置', 'Retention saved');
    await syncCenter();
    return;
  }
  if (form._settings) {
    if (!form._catalogReady || form._briefReady === false) throw new Error(tr('请等待模型选项和需求加载完成。', 'Wait for the models and ticket to load.'));
    body.settings = form._settings;
    if (form._keepModel) body.keepModel = true;
    else {
      body.model = selected(form.elements.model);
      body.effort = selected(form.elements.effort);
    }
  }
  if (action === 'settings') {
    body.network = form.elements.network.checked;
    body.gitCommit = form.elements.gitCommit.checked;
    body.isolated = form.elements.isolated.checked;
  }
  if (action === 'dispatch') {
    if (!form.querySelector('#ac-prerequisites').hidden) body.dependsOn = fields.getAll('dependsOn').map(Number);
    const standards = selectedStandards(form);
    if (standards.length) body.standards = standards;
    if (body.resumeFrom) body.resumeFrom = Number(body.resumeFrom);
    else delete body.resumeFrom;
    body.resolved = form._resolved;
    body.ticket = Number(body.ticket);
    body.revision = Number(form.elements.ticket.selectedOptions[0].dataset.revision);
    if (form.querySelector('#ac-scope').disabled) {
      body.dynamic = true;
    } else {
      body.paths = body.paths.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
      body.ue = form.elements.ue.checked;
    }
  }
  const job = form.dataset.job;
  if (job) body.controlRevision = form._controlRevision;
  if (form._updatedAt !== undefined) body.updatedAt = form._updatedAt;
  await request(job ? '/jobs/' + job + '/' + (action === 'withdraw' ? 'stop' : action) : '/' + action, body);
  if (!form.isConnected || !panel.open || s.project !== project) return;
  if (action === 'settings' && form.dataset.ticket) {
    const info = await snapshot();
    if (form.isConnected && panel.open) dispatchDialog(info, Number(form.dataset.ticket));
    return;
  }
  panel.close();
  toast(action === 'dispatch' ? tr('已加入调度队列', 'Added to queue') : action === 'settings' ? tr('已保存执行设置', 'Settings saved') : tr('操作已提交', 'Request submitted'));
  if (action === 'dispatch') {
    if (center.hidden || showWork) openCenter(true, body.ticket);
    else targetTicket = body.ticket;
  }
  await Promise.all([refresh(true), syncCenter()]);
}
