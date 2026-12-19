import { en, tr, message as localize, channelLabel } from './i18n.js';
import {
  $, ticketText, esc, icon, state as s, when, ticketNo, panel, show, copy, toast, centerRequest as request,
} from './ui.js';

const labels = {
  editing: [tr('任务分支', 'Task branch'), 'blue'], waiting: [tr('等待组合', 'Waiting'), 'gray'], preparing: [tr('组合中', 'Preparing'), 'violet'],
  ready: [tr('待验证', 'Ready to verify'), 'blue'], loading: [tr('载入中', 'Loading'), 'violet'], testing: [tr('验证中', 'Verifying'), 'violet'],
  checking: [tr('核验中', 'Checking'), 'violet'], attention: [tr('待复核', 'Review required'), 'amber'], passed: [tr('待合入', 'Ready to merge'), 'teal'], publishing: [tr('合入中', 'Merging'), 'violet'],
  merged: [tr('已合入', 'Merged'), 'teal'], blocked: [tr('需处理', 'Action required'), 'red'], fixing: [tr('待协调', 'Needs resolution'), 'amber'],
  returned: [tr('已退回', 'Returned'), 'amber'], abandoned: [tr('已撤回', 'Withdrawn'), 'gray'], canceled: [tr('已停止', 'Stopped'), 'gray'],
  empty: [tr('无文件变更', 'No file changes'), 'gray'], superseded: [tr('已接续', 'Superseded'), 'gray'],
};
const closed = v => ['merged', 'abandoned', 'empty', 'canceled', 'superseded'].includes(v.state);
const tag = v => {
  const [name, color] = labels[v.state] || [v.state, 'gray'];
  return `<span class="ac-tag ${color}">${esc(name)}</span>`;
};
const btn = (action, text, glyph, data = '', type = 'control') =>
  `<button type="button" class="${type}" data-do="wb-${action}" ${data}>${glyph ? icon(glyph) : ''}${text}</button>`;
const primary = (action, text, glyph, data) => btn(action, text, glyph, data, 'primary');
const pathAttr = path => `data-path="${esc(path)}"`;
const link = id => `<button class="link" data-do="detail" data-id="${id}">${ticketNo(id)}</button>`;
const short = id => id ? esc(id.slice(0, 10)) : '—';
const hash = id => id ? `<code title="${esc(id)}">${short(id)}</code>` : '—';
const pathCopy = path => `<div class="wb-copy"><code>${esc(path)}</code>${btn('copy', '', 'Copy', pathAttr(path) + ` title="${tr('复制路径', 'Copy path')}" aria-label="${tr('复制路径', 'Copy path')}"`, 'flat square')}</div>`;
const empty = (glyph, title, note) => `<div class="wb-empty">${icon(glyph, 27)}<b>${title}</b><span>${note}</span></div>`;
const upper = path => path.toUpperCase().replaceAll('\\', '/');
let view;
export function resetWork(ticket, tab = 'deliveries') {
  view = { tab, ticket, selected: new Map(), seq: 0, treeSeq: 0, items: [], locks: [] };
}
let checking = 0;
export async function checkLocalChanges(project) {
  const badge = $('#wb-badge');
  const current = ++checking;
  const showing = () => $('#workbench') && !$('#workbench').hidden;
  if (!project?.isolated || showing() || document.hidden) {
    badge.hidden = true;
    return;
  }
  if (badge.dataset.project !== String(project.id)) badge.hidden = true;
  const result = await request('/work/pulse', { project: project.id }).catch(() => null);
  if (checking !== current || s.project !== project.id || showing()) return;
  badge.dataset.project = project.id;
  badge.hidden = result?.total === 0;
  badge.innerHTML = icon('FileDiff') + `<span>${tr('本地变更', 'Local changes')}</span>` + (result?.total ?? tr('待检查', 'Pending'));
}
const api = (v, action, payload = {}) =>
  request('/work/' + action, { project: v.project, cwd: v.cwd, actor: s.user, ...payload });

function holder(v, path) {
  const file = upper(path);
  return v.locks.find(lock => {
    const p = upper(lock.path);
    return !p || p === file || file.startsWith(p + '/') || p.startsWith(file + '/');
  });
}

function actions(v, item, stale) {
  const { state, repairTicket, repairOf, ticket, interrupted } = item;
  const buttons = [];
  const automatic = v.automatic && !v.paused && !item.manualOnly && !interrupted && !item.reason;
  if (item.awaitingAcceptance)
    buttons.push(`<button class="primary" data-do="detail" data-id="${ticket}">${tr('查看待验收需求', 'Review ticket')}</button>`);
  if (closed(item) && item.task && !item.attached && !item.retiredAt && item.cacheCleanup?.state !== 'running')
    buttons.push(btn('retire', tr('回收干净工作区', 'Remove clean workspace'), 'FolderMinus'));
  if (state === 'editing') buttons.push(`<button class="control" data-do="ac-open" data-id="${ticket}">${tr('查看执行任务', 'View job')}</button>`);
  if (state === 'returned') buttons.push(`<button class="primary" data-do="ac-dispatch" data-id="${ticket}">${tr('重新分派', 'Dispatch again')}</button>`);
  if (state === 'fixing') buttons.push(`<button class="primary" data-do="detail" data-id="${repairTicket}">${tr('查看合并需求', 'View merge ticket')} ${ticketNo(repairTicket)}</button>`);
  if (state === 'attention' && !stale) buttons.push(primary('confirm-scope', tr('复核修复范围', 'Review fix scope'), 'FileCheck'));
  if (state === 'ready' && !stale && !automatic) buttons.push(primary('load', tr('载入验证区', 'Load for verification'), 'Play', v.lane ? `disabled title="${tr('验证区正在使用', 'Verification workspace in use')}"` : ''));
  if (state === 'testing') {
    if (!interrupted) {
      if (v.hasValidator) buttons.push(primary('check', tr('运行验证程序', 'Run validator'), 'Play'));
      buttons.push(btn('pass', tr('登记通过', 'Mark as passed'), 'Check', '', v.hasValidator ? 'control' : 'primary'),
        btn('fail', repairOf ? tr('登记回归', 'Report regression') : tr('回归转合并需求', 'Create merge ticket'), 'GitMerge'));
    }
    buttons.push(btn('release', tr('释放验证区', 'Release workspace'), 'Square'));
  }
  if (state === 'passed' && !automatic && (!stale || v.scan?.head === item.plan.candidate)) {
    buttons.push(primary('publish', v.automatic == null ? tr('验收并合入', 'Accept & merge') : item.reason ? tr('重试合入', 'Retry merge') : tr('合入正式分支', 'Merge to target'), 'GitMerge'));
  }
  if (['ready', 'passed', 'attention', 'blocked'].includes(state) && (!automatic || stale || ['attention', 'blocked'].includes(state)))
    buttons.push(btn('retry', tr('重新组合', 'Rebuild candidate'), 'RefreshCw', '', stale || state === 'blocked' ? 'primary' : 'control'));
  if (!repairOf && ['ready', 'passed', 'blocked', 'returned', 'fixing', 'waiting'].includes(state))
    buttons.push(btn('withdraw', tr('撤回交付', 'Withdraw delivery'), null, '', 'flat danger'));
  return buttons.length ? `<div class="wb-actions">${buttons.join('')}</div>` : '';
}

function cacheNote(v, { cacheCleanup: cache, retiredAt }) {
  if (!cache || retiredAt) return '';
  const waiting = v.paused ? tr('调度已暂停，恢复后在项目空闲时清理编译缓存。', 'The scheduler is paused. Build caches will be cleared once it resumes and the project is idle.') : tr('等待项目空闲后自动清理编译缓存。', 'Build caches will be cleared when the project is idle.');
  let message = cache.state === 'running' ? tr('正在清理编译缓存…', 'Clearing build caches…') : localize(cache.message);
  if (cache.state === 'pending') {
    message = waiting;
    if (cache.retryAt) {
      const time = new Date(cache.retryAt).toLocaleTimeString(en ? 'en-US' : 'zh-CN');
      const retry = v.paused || Date.now() >= cache.retryAt ? waiting :
        tr(`最早于 ${time} 在项目空闲时重试。`, `Retry when idle at or after ${time}.`);
      message = localize(cache.reason) + ' · ' + tr('重试', 'Retry') + ` ${cache.retries}/3 · ` + retry;
    }
  }
  return `<p class="wb-hint wb-cache">${esc(message)}</p>`;
}

function delivery(v, item) {
  if (!item) return empty('GitBranch', tr('等待首份交付', 'Waiting for a delivery'), tr('启用后分派的任务会在独立分支工作。可在这里查看验证和合入进度。', 'New jobs will use separate branches. Check verification and merge progress here.'));
  const { state, task, title, plan, tip, verifyPath, files, evidence, reason, ticket, repairOf } = item;
  const stale = v.scan && plan && !closed(item) && (v.scan.branch !== task.targetBranch || v.scan.head !== plan.target);
  const paths = plan?.delta ?? files ?? [];
  const owns = v.locks.filter(l => l.ticket === ticket && l.since);
  const active = ['testing', 'checking'].includes(state);
  return `<div class="wb-detail">
    <div class="wb-bar">${link(ticket)}${tag(item)}${repairOf ? `<span>${tr('原交付', 'Original delivery')} ${link(repairOf)}</span>` : ''}
      <time>${when(item.updated)}</time></div>
    <h2>${esc(ticketText(title))}</h2>
    ${item.merged && item.repairTicket ? `<p class="wb-hint">${tr(`已通过合并需求 ${link(item.repairTicket)} 一并合入`, `Merged with ticket ${link(item.repairTicket)}`)}</p>` : ''}
    ${item.mainBuild?.state === 'running' ? `<p class="wb-hint">${tr('代码已合入，正在编译主工程，请稍候。', 'Merged. Building the main project…')}</p>` : ''}
    ${item.mainBuild?.message ? `<p class="${item.mainBuild.state === 'succeeded' ? 'wb-hint' : 'ac-alert'}">${esc(localize(item.mainBuild.message))}</p>` : ''}
    ${item.awaitingAcceptance && (!item.mainBuild || item.mainBuild.state === 'succeeded') ? `<p class="wb-hint">${tr('改动已进入正式工程。确认效果后，在待验收区点「验收通过」。', 'Changes have been merged. Verify the result, then select “Accept” on the review card.')}</p>` : ''}
    ${task ? `<div class="wb-refs">
      <div>${tr('任务提交', 'Task commit')}<b>${hash(tip || task.head)}</b></div>
      ${icon('Plus')}<div>${tr('目标分支', 'Target')} · ${esc(task.targetBranch)}<b>${hash(plan?.target || task.base)}</b></div>
      ${icon('ArrowRight')}<div>${item.merged ? tr('已合入', 'Merged') : plan?.conflicts.length ? tr('冲突现场', 'Conflict') : tr('候选提交', 'Candidate')}<b>${hash(item.merged || plan?.candidate)}</b></div>
    </div>` : ''}
    ${v.paused && (state === 'waiting' || (v.automatic && !item.manualOnly && !reason && ['ready','passed'].includes(state))) ? `<p class="ac-alert">${tr('调度已暂停，自动处理将在开启后继续。', 'Scheduling is paused. Enable it to resume automatic processing.')}</p>` : ''}
    ${v.automatic && !v.paused && !item.manualOnly && !stale && !reason && ['ready','passed'].includes(state) ?
      `<p class="wb-hint">${state === 'ready' ? tr(`等待${v.channel}空闲后自动载入并检查候选版本。`, `Waiting for the ${v.channel} to load and check the candidate automatically.`) : tr('等待自动合入正式分支。', 'Waiting to merge into the target branch.')}</p>` : ''}
    ${stale && v.scan.head !== plan.candidate ? `<p class="ac-alert">${tr('正式分支已变化。请核对主线后重新组合并验证。', 'The target branch changed. Check it, rebuild the candidate and verify again.')}</p>` : ''}
    ${state === 'ready' && v.lane ? `<p class="ac-alert">${tr(`验证通道正由 ${ticketNo(v.lane.ticket)} 使用。`, `Ticket ${ticketNo(v.lane.ticket)} is using the verification slot.`)}</p>` : ''}
    ${reason ? `<p class="ac-alert wb-note">${esc(localize(reason))}</p>` : ''}
    ${plan?.resolution ? `<h3>${tr('合并 Agent 的单独改动', 'Merge agent changes')}</h3><div class="wb-scroll">${plan.resolution.touched.map(path => {
      const flags = [['tests', tr('验证', 'Test')], ['extra', tr('新增范围', 'Added scope')], ['removed', tr('删除', 'Deleted')]].filter(([k]) => plan.resolution[k].includes(path));
      return btn('diff', esc(path) + flags.map(([, label]) => '<small>' + label + '</small>').join(''),
        'FileDiff', pathAttr(path) + ' data-resolution="true" data-job="' + item.job + '"', 'wb-entry wb-link');
    }).join('')}</div>` : ''}
    ${active ? `<section class="wb-check"><b>${tr(`独立验证区 · 占用${v.channel}`, `Verification workspace · ${v.channel} reserved`)}</b>${pathCopy(verifyPath)}
      <small>${state === 'checking' ? tr('正在检查候选版本，请勿修改验证区。', 'Checking the candidate. Leave this workspace unchanged.') : tr('请在此目录验证候选版本。确认编辑器、构建与子进程退出后再登记结果或释放。', 'Verify the candidate in this folder. Close the editor, builds and child processes before recording a result or releasing the workspace.')}</small></section>` : ''}
    ${evidence ? `<section class="wb-proof"><b>${icon('CircleCheck')}${esc(evidence.method === 'validator' ? localize(evidence.actor) : evidence.actor)} · ${when(evidence.time)}</b>
      <p class="wb-note">${item.mainBuild && evidence.method === 'checkout' ? tr('合入前的验证区记录 · ', 'Pre-merge verification · ') : ''}${esc(evidence.method === 'checkout' ? localize(evidence.note) : evidence.note)}</p></section>` : ''}
    ${state === 'passed' && v.scan?.total ? `<p class="ac-alert">${tr('正式工程有本地变更。若刚才合入中断，请先与候选版本核对，勿直接提交或丢弃。', 'The main project has local changes. If a merge was interrupted, compare them with the candidate before committing or discarding.')}</p>` : ''}
    ${actions(v, item, stale)}
    ${item.retiredAt ? `<h3>${tr('已回收工作区 · 保留分支', 'Workspace removed · Branch retained')}</h3>${pathCopy(task.name)}` :
      task ? `<h3>${tr('任务工作区', 'Task workspace')}</h3>${pathCopy(task.path)}` : ''}
    ${cacheNote(v, item)}
    ${owns.length ? `<h3>${tr('保留的资产锁', 'Retained asset locks')} · ${owns.length}</h3>${owns.map(l => `<div class="wb-entry">${icon('LockKeyhole')}${esc(l.path)}</div>`).join('')}` : ''}
    ${plan?.conflicts.length ? `<p class="ac-alert">${tr('冲突文件　', 'Conflicting files · ')}${plan.conflicts.map(esc).join(tr('、', ', '))}</p>` : ''}
    ${tip ? `<h3>${plan ? tr('与目标版本的差异', 'Changes against target') : tr('任务改动', 'Task changes')} · ${paths.length}</h3>
    <div class="wb-scroll">${paths.map(path => btn('diff', esc(path), 'FileDiff', pathAttr(path) + ' data-job="' + item.job + '"', 'wb-entry wb-link')).join('')}</div>` : ''}
  </div>`;
}

function deliveries(v) {
  const active = v.items.filter(i => !closed(i));
  const last = v.items.filter(closed);
  const row = i => `<button type="button" class="ac-job" data-do="wb-select" data-job="${i.job}" aria-pressed="${i.job === v.job}">
    <span><span class="num">${ticketNo(i.ticket)}</span>${tag(i)}<time>${when(i.updated)}</time></span>
    <b>${esc(ticketText(i.title))}</b><span>${icon('GitCommitHorizontal', 14)}${short(i.tip || i.task?.head)}</span></button>`;
  return `<div class="wb-grid"><aside class="ac-card wb-list"><div class="ac-section">${tr('集成队列', 'Integration queue')} <small>${active.length} ${tr('项待处理', 'pending')}</small></div>
    ${active.map(row).join('') || `<p class="wb-hint">${tr('暂无待处理交付', 'No pending deliveries')}</p>`}
    ${last.length ? `<div class="ac-section">${tr('最近记录', 'Recent activity')}</div>${last.map(row).join('')}` : ''}</aside>
    <section class="ac-card" id="wb-item">${delivery(v, v.items.find(i => i.job === v.job))}</section></div>`;
}

const commitLimit = 256;
function selectable(v, f) {
  return f.version && !f.staged && !holder(v, f.path);
}

function files(v) {
  const { scan, selected } = v;
  if (!scan) return `<p class="wb-hint">${tr('正在读取本地 Git 状态…', 'Reading local Git status…')}</p>`;
  const eligible = scan.changes.filter(f => selectable(v, f)).length;
  const tooMany = selected.size > commitLimit;
  const changes = scan.changes.map(file => {
    const { path, flag, staged, version } = file;
    const lock = holder(v, path);
    const label = flag.startsWith('?') ? tr('新增', 'New') : flag.includes('D') ? tr('删除', 'Deleted') : flag.includes('A') ? tr('添加', 'Added') : tr('修改', 'Modified');
    const disabled = !version || staged || lock;
    return `<div class="wb-entry"><input type="checkbox" data-do="wb-pick" ${pathAttr(path)}
      aria-label="${tr('选择', 'Select')} ${esc(path)}" ${selected.has(path) ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
      <span class="wb-flag" title="${esc(flag)}">${label}</span>
      ${btn('diff', esc(path), null, pathAttr(path), 'wb-link')}
      <small>${lock ? tr('占用 ', 'Locked by ') + link(lock.ticket) : staged ? tr('外部暂存', 'Staged externally') : !version ? tr('只读', 'Read-only') : ''}</small></div>`;
  }).join('');
  return `<div class="wb-grid wb-wide"><section class="ac-card wb-detail">
    <div class="wb-bar"><b>${tr(`正式工程 · ${scan.total} 处变更`, `Local changes · ${scan.total}`)}</b><span class="spacer"></span>
      ${primary('commit', tr('本地提交', 'Commit locally') + (selected.size ? ' · ' + selected.size : ''), 'GitCommitHorizontal', selected.size && !tooMany ? '' : 'disabled')}</div>
    <div class="wb-entry wb-bulk">
      <label><input type="checkbox" data-do="wb-pick-all" aria-label="${tr('全选可提交文件', 'Select all eligible files')}"
        ${!eligible ? 'disabled' : selected.size === eligible ? 'checked' : ''}>${tr('全选', 'Select all')}</label>
      <span>${tr(`已选 ${selected.size} / ${eligible} 项`, `Selected ${selected.size} of ${eligible}`)}</span>
      ${eligible < scan.changes.length ? `<small>${tr('跳过已占用、只读和外部暂存的文件', 'Skips locked, read-only and externally staged files')}</small>` : ''}
    </div>
    ${tooMany ? `<p class="ac-alert">${tr(`一次最多提交 ${commitLimit} 项。`, `Limit of ${commitLimit} files per commit. `)}${btn('first-batch', tr(`只保留前 ${commitLimit} 项`, `Keep first ${commitLimit}`), null, '', 'link')}</p>` : ''}
    ${v.invalid ? `<p class="ac-alert">${tr('部分已选文件发生变化或被占用，请重新核对勾选。', 'Some files changed or became locked. Check the selection again.')}</p>` : ''}
    ${scan.changes.length < scan.total ? `<p class="ac-alert">${tr('仅显示前 2000 项，建议分批整理。', 'Showing the first 2,000 items. Work in batches.')}</p>` : ''}
    <div class="wb-scroll">${changes || empty('CircleCheck', tr('工作区干净', 'Working tree clean'), tr('没有待提交的本地改动', 'No local changes to commit'))}</div>
    </section><aside class="ac-card wb-detail"><b>${tr('最近提交', 'Recent commits')}</b>${scan.log.map(c =>
      `<div class="wb-entry">${hash(c.id)}<span>${esc(c.title)}</span></div>`).join('')}</aside></div>`;
}

function tree(v) {
  const { folder, locks, offset } = v;
  if (!folder) return `<p class="wb-hint">${tr('正在读取工程目录…', 'Reading project folder…')}</p>`;
  const parts = folder.path.split('/').filter(Boolean);
  const breadcrumb = [tr('工程根目录', 'Project root'), ...parts].map((label, i) =>
    btn('folder', esc(label), i ? '' : 'FolderOpen', pathAttr(parts.slice(0, i).join('/')), 'link')).join(icon('ChevronRight', 14));
  const rows = folder.entries.map(entry => {
    const { path, dir, name, editable, ignored } = entry;
    const lock = holder(v, path);
    const flag = v.scan?.changes.find(c => c.path === path);
    const label = ignored ? tr('已忽略', 'Ignored') : dir ? '' : editable ? tr('文本', 'Text') : tr('仅浏览', 'View only');
    return `<div class="wb-entry">
      ${btn(dir ? 'folder' : 'open', esc(name), dir ? 'Folder' : 'File', pathAttr(path) + (ignored || !dir && !editable ? ' disabled' : ''), 'wb-link')}
      <small>${flag ? tr('本地改动　', 'Local changes · ') : ''}${lock ? (dir ? tr('含占用 ', 'Locks held by ') : tr('占用 ', 'Locked by ')) + link(lock.ticket) : label}</small></div>`;
  }).join('');
  const unique = locks.filter((l, i) => locks.findIndex(k => k.ticket === l.ticket && k.path === l.path) === i);
  return `<div class="wb-grid wb-wide"><section class="ac-card wb-detail">
    <div class="wb-bar">${breadcrumb}<span class="spacer"></span>${btn('new', tr('新建文件', 'New file'), 'Plus')}</div>
    <div class="wb-scroll">${rows || `<p class="wb-hint">${tr('当前目录为空', 'This folder is empty')}</p>`}</div>
    <div class="wb-bar wb-pages"><small>${tr(`${folder.total} 项`, `Items · ${folder.total}`)}</small>
    ${offset ? btn('folder', tr('上一页', 'Previous'), '', pathAttr(folder.path) + ` data-offset="${offset - 250}"`) : ''}
    ${offset + 250 < folder.total ? btn('folder', tr('下一页', 'Next'), '', pathAttr(folder.path) + ` data-offset="${offset + 250}"`) : ''}</div>
    </section><aside class="ac-card wb-detail"><b>${tr('写入占用', 'Write locks')} · ${unique.length}</b>
    <p class="wb-hint">${tr('工程内支持编辑 512 KiB 以内的 UTF-8 文本。二进制资产请用原编辑器处理。', 'Edit UTF-8 text files up to 512 KiB here. Use the original editor for binary assets.')}</p>
    ${unique.map(l => `<div class="wb-entry">${icon('LockKeyhole')}<span>${esc(l.path || tr('整个工程', 'Entire project'))}</span>${link(l.ticket)}</div>`).join('') || `<small>${tr('当前没有写入占用', 'No active write locks')}</small>`}
    <h3>${tr('工作区存放位置', 'Workspace location')}</h3>${pathCopy(v.directory)}</aside></div>`;
}

function draw(v) {
  const root = $('#workbench');
  if (!root || root.hidden || v !== view) return;
  const tabs = [['deliveries', tr('集成交付', 'Integration'), 'GitMerge'], ['changes', tr('本地变更', 'Local changes'), 'FileDiff'], ['tree', tr('工程文件', 'Project files'), 'Folders']];
  const html = `<div class="wb-nav"><nav aria-label="${tr('工程与版本', 'Project & versions')}">${tabs.map(([id, name, glyph]) =>
    btn('tab', name + (id === 'changes' && v.scan?.total ? `<em>${v.scan.total}</em>` : ''), glyph,
      `data-tab="${id}" aria-pressed="${id === v.tab}"`, 'wb-tab')).join('')}</nav>
    <span class="wb-bar">${v.scan ? icon('GitBranch') + esc(v.scan.branch) + hash(v.scan.head) : ''}
      ${btn('refresh', tr('刷新', 'Refresh'), 'RefreshCw', '', 'flat')}</span></div>
    ${v.scanError ? `<p class="ac-alert">${esc(v.scanError)}</p>` : ''}
    ${v.tab === 'deliveries' && v.automatic == null && v.directory ? `<p class="ac-alert">${tr('当前服务仍使用手动合入流程。等执行和验证结束后，重启 QuestBoard 并开启调度即可启用自动合入。', 'This service still uses manual merges. After all work and verification finish, restart QuestBoard and enable scheduling to use automatic merges.')}</p>` : ''}
    ${v.tab === 'deliveries' ? deliveries(v) : v.tab === 'changes' ? files(v) : tree(v)}`;
  if (root._rendered === html) return;
  const scroll = [...root.querySelectorAll('.wb-list,.wb-scroll')].map(n => n.scrollTop);
  const focus = document.activeElement;
  const refocus = root.contains(focus) && focus.dataset.do && { ...focus.dataset };
  root.innerHTML = root._rendered = html;
  const all = root.querySelector('[data-do="wb-pick-all"]');
  if (all) all.indeterminate = !all.checked && v.selected.size > 0;
  if (v.lastTab === v.tab) {
    root.querySelectorAll('.wb-list,.wb-scroll').forEach((n, i) => n.scrollTop = scroll[i] || 0);
    if (refocus) [...root.querySelectorAll('[data-do]')].find(b => Object.keys(refocus).every(k =>
      b.dataset[k] === refocus[k]))?.focus({ preventScroll: true });
  }
  v.lastTab = v.tab;
}

async function browse(v, path, offset = 0) {
  const current = ++v.treeSeq;
  v.opening = true;
  try {
    const result = await api(v, 'tree', { path, offset });
    if (view !== v || current !== v.treeSeq) return;
    v.folder = result;
    v.offset = offset;
    v.treeDirty = false;
    draw(v);
  } finally {
    if (current === v.treeSeq) v.opening = false;
  }
}

async function sync(v, force = false) {
  const current = ++v.seq;
  const treeAtStart = v.treeSeq;
  const scan = force || !v.lastScan || Date.now() - v.lastScan >= 3500;
  const [list, git] = await Promise.all([api(v, 'list'), scan
    ? api(v, 'scan', { force }).catch(e => ({ error: e.message })) : undefined]);
  if (v !== view || current !== v.seq) return;
  Object.assign(v, list);
  if (git) {
    v.lastScan = Date.now();
    v.scanError = git.error;
    if (v.folder && (v.scan?.head !== git.head || v.scan?.total !== git.total ||
      git.changes?.some((file, i) => file.path !== v.scan?.changes[i]?.path))) v.treeDirty = true;
    v.scan = git.error ? null : git;
  }
  const currentFiles = new Map(v.scan?.changes.map(f => [f.path, f]));
  for (const [path, version] of v.selected) {
    const f = currentFiles.get(path);
    if (!f || f.version !== version || !selectable(v, f)) {
      v.selected.delete(path);
      v.invalid = true;
    }
  }
  const selected = v.items.find(i => i.ticket === v.ticket) || v.items.find(i => i.job === v.job)
    || v.items.find(i => !closed(i)) || v.items[0];
  v.job = selected?.job;
  v.ticket = undefined;
  draw(v);
  // Never let a late background scan override a more recent folder click.
  if (v.tab === 'tree' && !v.opening && treeAtStart === v.treeSeq && (force || !v.folder || v.treeDirty)) {
    await browse(v, v.folder?.path || '', v.offset);
  }
}

export async function syncWork({ project, settings, paused }) {
  if (view.cwd && (view.cwd !== settings.cwd || view.project !== project)) resetWork();
  Object.assign(view, { project, cwd: settings.cwd, paused, channel: channelLabel(settings) });
  return sync(view);
}

function dialog(v, action, body, title, content, submit, wide = false) {
  show(title, `<form class="content ac-form" data-kind="ac-work">${content}
    <div class="actions"><button class="control" type="button" data-do="close">${submit ? tr('取消', 'Cancel') : tr('关闭', 'Close')}</button>
      ${submit ? `<button class="primary">${submit}</button>` : ''}</div></form>`, wide ? 'wb-dialog' : '');
  const form = panel.querySelector('form');
  form._work = { v, action, body };
  return form;
}

async function editor(v, path) {
  const create = path === undefined;
  const file = create ? { text: '', version: null } : await api(v, 'open', { path });
  if (v !== view || panel.open) return;
  const lock = !create && holder(v, path);
  const prefix = v.folder?.path ? v.folder.path + '/' : '';
  const form = dialog(v, 'save', { path, prefix, version: file.version }, create ? tr('新建工程文件', 'New project file') : lock ? tr('查看工程文件', 'View project file') : tr('编辑工程文件', 'Edit project file'),
    (create ? `<label>${tr('文件名', 'File name')} <small>${esc(prefix || tr('根目录', 'Root'))}</small>
      <input name="filename" autofocus required maxlength="240" placeholder="Notes.md"></label>` : `<div class="wb-name">${esc(path)}</div>`)
    + (lock ? `<p class="ac-alert">${tr(`需求 ${ticketNo(lock.ticket)} 正在占用此文件，暂时只读。`, `Ticket ${ticketNo(lock.ticket)} has locked this file. It is read-only for now.`)}</p>` : '')
    + `<label>${tr('文本内容', 'Contents')}<textarea class="wb-code" name="text" spellcheck="false" wrap="off" ${lock ? 'readonly' : ''}></textarea></label>
      <small>${tr('保存到正式工程。请在「本地变更」中检查并提交。', 'Saves to the main project. Review and commit under Local changes.')}</small>`, lock ? '' : tr('保存文件', 'Save file'), true);
  form.elements.text.value = file.text;
  if (lock) form.addEventListener('submit', e => { e.preventDefault(); e.stopPropagation(); });
}

async function diff(v, path, job, resolution) {
  const { notice, diff } = await api(v, 'diff', { path, job, resolution });
  if (v !== view || panel.open) return;
  const lines = diff.split('\n').map(l =>
    `<span class="${l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'at' : ''}">${esc(l)}</span>`).join('\n');
  show(resolution ? tr('合并 Agent 的单独改动', 'Merge agent changes') : job ? tr('交付差异', 'Delivery diff') : tr('本地差异', 'Local diff'), `<div class="content"><div class="wb-name">${esc(path)}</div>
    ${notice ? `<p class="ac-alert">${esc(localize(notice))}</p>` : ''}
    ${diff ? `<pre class="wb-code">${lines}</pre>` : !notice ? `<p>${tr('没有可显示的文本差异。', 'No text differences to display.')}</p>` : ''}</div>`, 'wb-dialog');
}

const operations = {
  'confirm-scope': [tr('复核修复范围', 'Review fix scope'), tr('请检查修复差异及测试范围。确认后仍需独立验证和最终验收。若改动不合适，请从需求详情退回修改。', 'Check the changes and test coverage. The fix still needs independent verification and final review. Request changes in the ticket if needed.')],
  retire: [tr('回收工作区', 'Remove workspace'), tr('确认已关闭使用此目录的编辑器和进程。仅移除下列已结束、干净的任务目录，保留分支和历史提交。存在改动或忽略文件时停止。', 'Close all editors and processes using this folder first. This removes only the clean, completed workspace below. The branch and commits are kept. Any changes or ignored files will stop removal.')],
  load: [tr('载入验证区', 'Load for verification'), tr('将候选版本检出到单独的验证目录，并占用编辑器通道。请确保上一次验证的进程已退出。', 'Check out the candidate in a separate folder and reserve the editor slot. Make sure previous verification processes have exited.')],
  retry: [tr('重新组合', 'Rebuild candidate'), tr('将按当前主线重新组合，原验证结果随之失效。组合任务由调度器处理。', 'Rebuild the candidate against the current target branch. This invalidates previous verification results. The scheduler handles the rebuild.')],
  pass: [tr('登记通过', 'Mark as passed'), tr('请确认已在下方候选版本上完成验证，且所有验证进程均已退出。登记后释放编辑器通道。', 'Confirm that you verified the candidate below and all verification processes have exited. Recording a pass releases the editor slot.')],
  fail: [tr('登记组合回归', 'Report integration regression'), tr('请确认验证进程均已退出。原始交付将生成合并需求，等待你分派。若合并需求仍有回归，将交由制作人处理。', 'Confirm that all verification processes have exited. A regression in the original delivery creates a merge ticket for you to dispatch. A regression in that fix goes to the producer.')],
  check: [tr('运行验证程序', 'Run validator'), tr('仅运行本机配置的验证程序。请先退出手动打开的编辑器和其他验证进程。', 'Run the locally configured validator. First close any editors or other verification processes you opened manually.')],
  release: [tr('释放验证区', 'Release workspace'), tr('请确认编辑器及所有验证子进程已退出。释放后需重新载入验证。', 'Confirm that the editor and all verification processes have exited. You will need to load the candidate again to verify it.')],
  publish: [tr('合入正式分支', 'Merge to target'), tr('请先关闭打开正式工程的编辑器和游戏进程。确认后合入本地正式分支并释放资产锁。需求仍待验收。', 'First close the editor and game processes using the main project. Merging into the local target branch releases asset locks. The ticket will still need review.')],
  withdraw: [tr('撤回交付', 'Withdraw delivery'), tr('释放资产锁并将原需求转回待接单，关闭未执行的合并需求。原分支保留，下次从新的主线版本开始。', 'Release asset locks, reopen the original ticket and close any unstarted merge ticket. The original branch stays intact. New work starts from the latest target commit.')],
};
export async function workAction(button) {
  const v = view;
  const { path, job, offset, tab } = button.dataset;
  const action = button.dataset.do.slice(3);
  switch (action) {
    case 'tab':
      v.tab = tab;
      draw(v);
      return sync(v, true);
    case 'refresh': return sync(v, true);
    case 'copy': return copy(path);
    case 'save-copy': {
      const form = button.closest('form');
      if (form?._work?.action !== 'save') return;
      const previous = form._work.body.path;
      const prefix = previous.slice(0, previous.lastIndexOf('/') + 1);
      form._work.body = { prefix, version: null };
      const label = document.createElement('label');
      label.innerHTML = `${tr('另存为', 'Save as')} <small>${esc(prefix || tr('根目录', 'Root'))}</small><input name="filename" required maxlength="240">`;
      button.closest('.wb-conflict').replaceWith(label);
      form.querySelector('button.primary').textContent = tr('保存新文件', 'Save new file');
      label.querySelector('input').focus();
      return;
    }
    case 'folder': return browse(v, path, Number(offset || 0));
    case 'select':
      v.job = Number(job);
      draw(v);
      if (innerWidth <= 800) $('#wb-item')?.scrollIntoView({ block: 'start' });
      return;
    case 'diff': return diff(v, path, job ? Number(job) : undefined, button.dataset.resolution === 'true');
    case 'new': case 'open': return editor(v, path);
    case 'first-batch':
    case 'pick-all': {
      const files = v.scan.changes.filter(f => selectable(v, f));
      const picks = action === 'first-batch' ? files.filter(f => v.selected.has(f.path)).slice(0, commitLimit)
        : button.checked ? files : [];
      v.selected = new Map(picks.map(f => [f.path, f.version]));
      v.invalid = false;
      draw(v);
      return;
    }
    case 'pick': {
      const file = v.scan.changes.find(f => f.path === path);
      if (button.checked && file && selectable(v, file)) v.selected.set(path, file.version);
      else v.selected.delete(path);
      v.invalid = false;
      draw(v);
      return;
    }
    case 'commit': {
      const files = [...v.selected].map(([path, version]) => ({ path, version }));
      if (!files.length || !v.scan) throw new Error(tr('请先勾选文件', 'Select files first'));
      const choices = s.tickets.filter(t => !t.dispatchStatus).map(t =>
        `<option value="${t.id}" data-revision="${t.revision}">${ticketNo(t.id)} · ${esc(ticketText(t.title))}</option>`).join('');
      dialog(v, 'commit', { head: v.scan.head, branch: v.scan.branch, files }, tr('提交本地改动', 'Commit local changes'),
        `<p>${esc(v.scan.branch)} · ${hash(v.scan.head)} · ${tr(`${files.length} 个文件`, `Files · ${files.length}`)}</p>
        <div class="wb-scroll">${files.map(f => `<div class="wb-name">${esc(f.path)}</div>`).join('')}</div>
        <label>${tr('关联需求', 'Link a ticket')} <small>${tr('选填，将提交号写入需求动态', 'Optional. Add the commit ID to the ticket timeline.')}</small>
          <select name="ticket"><option value="">${tr('不关联', 'No linked ticket')}</option>${choices}</select></label>
        <label>${tr('提交说明', 'Commit message')}<textarea name="message" required autofocus maxlength="1000" rows="3"></textarea></label>
        <small>${tr('只提交上述文件，保留其他暂存内容。不会推送。', 'Only the files above will be committed locally. Other staged changes stay intact. Nothing will be pushed.')}</small>`, tr('确认本地提交', 'Commit locally'));
      return;
    }
  }
  const item = v.items.find(i => i.job === v.job);
  if (!item || !operations[action]) throw new Error(tr('请刷新后重新选择交付', 'Refresh and select the delivery again.'));
  const { updated, revision, plan, tip } = item;
  const body = { job: item.job, updated, revision, candidate: plan?.candidate };
  if (action === 'withdraw') body.confirm = tip;
  if (action === 'retire') body.confirm = tip || item.task.head;
  if (action === 'release') body.confirm = plan.candidate;
  const [title, message] = action === 'publish' && v.automatic == null
    ? [tr('验收并合入', 'Accept & merge'), tr('当前服务仍使用旧流程。确认将合入本地正式分支并完成需求。请先关闭正式工程的编辑器。', 'This service uses the previous workflow. Confirm to merge into the local target branch and close the ticket. First close the editor in the main project.')]
    : operations[action];
  dialog(v, action, body, title, `<div class="context">${ticketNo(item.ticket)} ${esc(ticketText(item.title))}</div>
    <p>${message}</p>
    <div class="wb-name">${esc(action === 'retire' ? item.task.path : item.task?.targetBranch || '')}
      · ${esc(body.confirm || plan?.candidate || tip)}</div>
    ${action === 'publish' && item.repairOf ? `<p class="ac-alert">${tr('同时合入原需求', 'Also merges the original ticket')} ${ticketNo(item.repairOf)}</p>` : ''}
    ${['fail', 'confirm-scope'].includes(action) || (action === 'pass' && v.automatic == null) ? `<label>${action === 'pass' ? tr('验证结果与依据', 'Verification results and evidence') : action === 'fail' ? tr('回归现象与复现步骤', 'Regression and steps to reproduce') : tr('允许此修复范围的理由', 'Why this fix is in scope')}
      <textarea name="note" required maxlength="6000" rows="4" autofocus></textarea></label>` : ''}`, en ? title : '确认' + title);
}

const saveConflicts = [
  '磁盘上的文件已更新，请重新打开并核对差异',
  '保存期间文件被修改，已取消覆盖',
].map(localize);

export async function submitWork(form) {
  const { v, action, body } = form._work;
  if (v !== view || s.project !== v.project) throw new Error(tr('当前工程已切换，请重新打开', 'Project changed. Reopen this window.'));
  const input = Object.fromEntries(new FormData(form));
  if (action === 'commit') {
    if (input.ticket) {
      input.ticket = Number(input.ticket);
      input.revision = Number(form.elements.ticket.selectedOptions[0].dataset.revision);
    } else delete input.ticket;
  }
  if (action === 'save') {
    if (form.elements.text.readOnly) throw new Error(tr('占用中的文件只读', 'Locked files are read-only.'));
    if (body.version === null) {
      const name = input.filename?.trim();
      if (!name || /[\\/]/.test(name)) throw new Error(tr('请只填写当前目录下的文件名', 'Enter just the file name for this folder.'));
      input.path = body.prefix + name;
    }
  }
  let result;
  try {
    result = await api(v, action, { ...body, ...input });
  } catch (error) {
    if (action === 'save' && body.version && saveConflicts.includes(error.message)) {
      const current = await api(v, 'open', { path: body.path }).catch(() => null);
      if (current && form.isConnected) {
        let notice = form.querySelector('.wb-conflict');
        if (!notice) {
          notice = document.createElement('section');
          notice.className = 'wb-conflict';
          notice.innerHTML = `<details><summary>${tr('查看磁盘上的最新内容', 'View latest contents on disk')}</summary><pre class="wb-code"></pre></details>
            ${btn('save-copy', tr('把我的编辑另存为新文件', 'Save my edits as a new file'), 'Copy')}`;
          form.querySelector('.actions').before(notice);
        }
        notice.querySelector('pre').textContent = current.text;
      }
    }
    throw error;
  }
  if (v !== view) return;
  v.lastScan = 0;
  if (action === 'commit') {
    v.selected.clear();
    v.invalid = false;
  }
  if (action === 'save') v.treeDirty = true;
  if (form.isConnected && panel.open) panel.close();
  toast(result.commit ? tr('已提交 ', 'Committed ') + short(result.commit) : action === 'save' ? tr('已保存，请在本地变更中提交', 'Saved. Commit your edits under Local changes.') : tr('版本状态已更新', 'Version status updated'));
}
