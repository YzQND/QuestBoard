import { randomUUID } from 'node:crypto';
import { ensure } from './queue.mjs';
import { snapshotDelivery } from './repair.mjs';
import { work } from './worker.mjs';
import { storedPath } from './paths.mjs';

const day = 86400000;
const label = kind => kind === 'redo' ? '恢复' : '撤销';

// Match an acceptance to the exact Agent submission. A later reopening does
// not change the date of a previous acceptance or accept a rejected delivery.
function acceptance(q, v) {
  const job = q.job(v.job);
  if (job.project !== v.project || job.ticket !== v.ticket || job.cwd !== v.cwd) return;
  return q.reviewEvents(job).find(e => e.status === 'done')?.time;
}

function sources(q, project, cwd) {
  return q.versions.merged(project).filter(v => v.cwd === cwd && v.task && v.merged && v.plan?.target);
}

export function history(board, q, project, cwd) {
  const rows = sources(q, project, cwd);
  const retention = q.versions.retention(project);
  const tickets = new Map();
  const items = rows.map(v => {
    if (!tickets.has(v.ticket)) {
      const t = q.db.prepare('SELECT title,status FROM tickets WHERE id=?').get(v.ticket);
      tickets.set(v.ticket, { ...t, pending: (q.versions.pendingOperation(v.ticket) || q.versions.draftFor(v.ticket))?.ticket });
    }
    const { title, status, pending } = tickets.get(v.ticket);
    const acceptedAt = acceptance(q, v);
    const dueAt = acceptedAt != null && retention.autoRecycle && status === 'done' && !v.retiredAt && !v.pinned
      ? acceptedAt + retention.retentionDays * day : undefined;
    const eligible = !v.repair && !v.operation && status === 'done' && !pending;
    const recycle = board.recycling?.job === v.job ? { ...v.recycle, state: 'running' } : v.recycle;
    return { job: v.job, ticket: v.ticket, title, updated: v.updated, merged: v.merged, pinned: !!v.pinned,
      task: { path: v.task.path, name: v.task.name }, acceptedAt, dueAt, retiredAt: v.retiredAt, recycle,
      pending, operation: v.operation, repairOf: v.repair?.ticket, undoneBy: v.undoneBy,
      noChanges: v.plan.delta?.length === 0,
      canUndo: eligible && !v.undoneBy && v.plan.delta?.length !== 0, canRedo: eligible && !!v.undoneBy };
  });
  return { items, retention };
}

export function pinOrRetry(board, q, tx, action, body) {
  const { job, updated, project, cwd, pinned } = body;
  ensure(Number.isSafeInteger(job) && job > 0, '交付编号无效', 400);
  const v = q.versions.get(job);
  ensure(v?.state === 'merged' && v.project === project && v.cwd === cwd && v.space === q.versions.mode(project) &&
    v.updated === updated && v.task && !v.retiredAt && !board.active(project) && board.cleaning?.job !== job,
    '交付或工作区状态已变化，请刷新后重试');
  const patch = {};
  if (action === 'pin') {
    ensure(typeof pinned === 'boolean', '保留设置无效', 400);
    patch.pinned = pinned;
  } else {
    ensure(!v.pinned && v.recycle?.state === 'skipped', '该工作区无需重新检查');
    patch.recycle = { ...v.recycle, state: 'pending', retries: 0, retryAt: 0, reason: '' };
  }
  q.versions.edit(v, v.state, patch, tx.now);
  board.nextRecycle = 0;
  return { ok: true };
}

function recyclable(q, v, now) {
  if (v?.state !== 'merged' || !v.task || !v.merged || !v.tip || v.retiredAt || v.pinned ||
      v.cacheCleanup?.state === 'pending' || (v.recycle && (v.recycle.state !== 'pending' || v.recycle.retryAt > now)) ||
      q.versions.mode(v.project) !== v.space ||
      q.settings(v.project)?.cwd !== v.cwd || q.versions.attached(v.task.path)) return false;
  const ticket = q.db.prepare('SELECT status FROM tickets WHERE id=?').get(v.ticket);
  if (ticket?.status !== 'done' || q.versions.pendingOperation(v.ticket) || q.versions.draftFor(v.ticket)) return false;
  const { autoRecycle, retentionDays } = q.versions.retention(v.project);
  const acceptedAt = acceptance(q, v);
  if (!autoRecycle || acceptedAt == null || acceptedAt + retentionDays * day > now) return false;
  const id = Number(v.task.name?.split('/').at(-1));
  if (!Number.isSafeInteger(id) || id <= 0 || id > v.job) return false;
  const owner = q.versions.get(id);
  return owner?.ticket === v.ticket && owner.project === v.project && owner.cwd === v.cwd &&
    owner.space === v.space && owner.task?.path === v.task.path && owner.task.name === v.task.name &&
    (owner.job === v.job || owner.state === 'superseded');
}

// A retry may see a smaller source after an interrupted removal. Keep every
// verified archive reachable, even if this attempt found nothing to archive.
export function recycleOutcome(previous, result, now) {
  const retries = previous?.retries ?? 0;
  const delay = result.retryable && !result.removed && [5, 15, 45][retries];
  const copies = [...(previous?.copies ?? [])];
  if (result.archive && !copies.some(c => c.archive === result.archive))
    copies.push({ archive: result.archive, archived: result.archived, archiveBytes: result.archiveBytes });
  const saved = { ...result, time: now, copies, retries };
  if (!result.archive && copies.length) Object.assign(saved, copies.at(-1));
  if (delay) Object.assign(saved, { state: 'pending', retries: retries + 1, retryAt: now + delay * 1000 });
  return saved;
}

// Only one worker, behind dispatch, integration and cache cleanup. Keep the
// checkout reserved until the worker finishes, including every confirmation.
export function recycleNext(board) {
  if (board.recycling || board.cleaning || board.center.paused || board.center.closing ||
      board.nextRecycle > Date.now()) return;
  board.nextRecycle = Date.now() + 30000;
  const v = board.store.control((q, tx) => {
    const rows = q.db.prepare(`SELECT v.job,v.project FROM versions v JOIN tickets t ON t.id=v.ticket
      JOIN isolation i ON i.project=v.project LEFT JOIN workspace_retention r ON r.project=v.project
      WHERE v.state='merged' AND t.status='done' AND COALESCE(r.enabled,1)=1
      AND json_extract(v.data,'$.space')=i.space AND json_extract(v.data,'$.retiredAt') IS NULL
      AND json_extract(v.data,'$.pinned') IS NOT 1
      AND COALESCE(json_extract(v.data,'$.recycle.state'),'pending')='pending'
      AND json_extract(v.data,'$.cacheCleanup.state') IS NOT 'pending'
      AND EXISTS(SELECT 1 FROM events e WHERE e.ticket=v.ticket AND e.action='accept'
        AND e.createdAt<=? - COALESCE(r.days,3)*86400000)
      ORDER BY v.job`).all(tx.now);
    const busy = new Set([...q.current(), ...q.manual()].map(j => j.project));
    for (const { job, project } of rows) {
      if (busy.has(project) || board.active(project) || q.versions.lane()?.project === project) continue;
      const row = q.versions.get(job);
      if (!recyclable(q, row, tx.now)) continue;
      q.fileWrites.add(project);
      q.recycling.add(row.ticket);
      return row;
    }
  });
  if (!v) return;
  board.recycling = v;
  board.writing.add(v.project);
  const confirm = () => !board.center.paused && !board.center.closing && board.store.control((q, tx) => {
    const row = q.versions.get(v.job);
    return row?.updated === v.updated && recyclable(q, row, tx.now) &&
      ![...q.current(), ...q.manual(), q.versions.lane()].some(j => j?.project === v.project);
  });
  const { cwd, space, task, tip, merged, state, engineProfile } = v;
  const retries = v.recycle?.retries ?? 0;
  board.track(work('recycleTask', { cwd, space, task, tip, merged, state, engineProfile, retries }, confirm)
    .catch(error => ({ state: 'skipped', reason: error.safe ? error.message : '回收进程异常，请检查工作区' }))
    .then(result => {
      if (!result) return;
      board.store.control((q, tx) => {
        const row = q.versions.get(v.job);
        ensure(row?.updated === v.updated, '回收期间交付记录已更新');
        const recycle = recycleOutcome(row.recycle, result, tx.now);
        q.versions.edit(row, row.state, { recycle }, tx.now);
        if (result.state === 'done') q.versions.retired(task.path, tx.now);
        const message = recycle.state === 'done' ? '已自动回收工作区，保留分支与会话关联。' +
          (recycle.archive ? '归档目录 ' + recycle.archive : '') : recycle.state === 'pending' ?
          '工作区暂时被占用，等待重试（' + recycle.retries + '/3）。' + result.reason : '已跳过工作区回收。' + result.reason;
        q.db.prepare("INSERT INTO job_log(job,time,kind,text) VALUES(?,?,'status',?)").run(v.job, tx.now, message);
      });
      board.nextRecycle = 0;
    }).catch(() => board.center.pause('回收记录写入失败，请检查历史交付'))
    .finally(() => {
      board.writing.delete(v.project);
      board.store.control(q => { q.fileWrites.delete(v.project); q.recycling.delete(v.ticket); });
      board.recycling = null;
    }));
}

// Resolve all hashes and paths server-side. For a repair, the original ticket
// owns the single actual integrated delta. The repair ticket is display-only.
function selection(q, tx, { project, cwd, mode, ticket, job }) {
  ensure(['latest', 'job', 'all', 'redo'].includes(mode) && Number.isSafeInteger(ticket) && ticket > 0,
    '请选择需求和要处理的交付', 400);
  const origin = tx.detail(ticket);
  ensure(origin.project === project && origin.status === 'done' && !q.has(ticket) &&
    !q.versions.latest(ticket) && !q.versions.pendingOperation(ticket) && !q.versions.draftFor(ticket),
    '原需求未验收、正在处理或存在待合入的撤销或恢复');
  const versions = sources(q, project, cwd);
  // A previously merged round may have been reopened before acceptance.
  // Its changes are still part of "entire ticket", but it is never auto-recycled.
  const roots = versions.filter(v => v.ticket === ticket && !v.operation && !v.repair);
  const kind = mode === 'redo' ? 'redo' : 'undo';
  let selected, changes;
  if (kind === 'redo') {
    const undo = versions.find(v => v.job === job);
    ensure(undo?.operation?.kind === 'undo' && undo.operation.ticket === ticket, '找不到对应的撤销记录');
    selected = roots.filter(v => v.undoneBy === job);
    ensure(selected.length && selected.length === undo.operation.jobs.length &&
      selected.every(v => undo.operation.jobs.includes(v.job)), '该撤销已恢复或关联交付已变化');
    changes = [undo];
  } else {
    const active = roots.filter(v => !v.undoneBy && v.plan.delta?.length !== 0);
    selected = mode === 'job' ? active.filter(v => v.job === job) : mode === 'latest' ? active.slice(0, 1) : active;
    ensure(selected.length, '该交付已撤销或没有已验收的合入记录');
    changes = selected;
  }
  const targetBranch = selected[0].task.targetBranch;
  const deliveries = kind === 'redo' ? [...selected, ...changes] : selected;
  ensure(targetBranch && deliveries.every(v => v.task.targetBranch === targetBranch &&
    v.plan.candidate === v.merged), '历史交付的分支或合入记录不一致');
  const operation = { kind, ticket, jobs: selected.map(v => v.job), ...(kind === 'redo' ? { undo: job } : {}) };
  const payload = { cwd, targetBranch, space: q.versions.mode(project), redo: kind === 'redo',
    changes: changes.map(v => ({ target: v.plan.target, merged: v.merged })) };
  const key = JSON.stringify([project, mode, origin.revision, operation, payload]);
  return { key, operation, payload, origin, versions };
}

function createDelivery(q, tx, selection, preview, actor) {
  const { operation, origin, payload } = selection;
  const { project, priority, category } = origin;
  const description = label(operation.kind) + '需求 #' + origin.id + ' 的交付 ' +
    operation.jobs.map(j => '#' + j).join('、') + '\n主线 ' + preview.head;
  const acceptance = '核对实际差异，验证相关功能和引用，保留其他需求及后续修改。';
  const t = tx.create({ project, creator: actor, category, priority, description, acceptance,
    title: (label(operation.kind) + ' · #' + origin.id + ' · ' + origin.title).slice(0, 160) });
  // A separate local delivery preserves the original submit/accept timestamps
  // and session. No driver is launched and no credential is copied.
  q.enqueue(t, { cwd: payload.cwd, provider: 'questboard', model: '', isolated: true,
    kind: 'history', ue: false, paths: preview.files }, tx.now);
  const job = q.job(q.versions.latest(t.id).job);
  tx.take(job);
  const result = { result: description, verification: '已预览改动。等待独立验证和人工合入。' };
  tx.finish(job, result.result, result.verification);
  q.update(job, 'review', result.verification, tx.now);
  q.versions.reserve(job, tx.now);
  q.versions.edit(q.versions.get(job.id), 'reversing', { operation, manualOnly: true,
    files: preview.files, ...snapshotDelivery(t, result) }, tx.now);
  return { job: job.id, ticket: t.id };
}

// Conflict resolution is an unassigned ticket. No process, platform or
// credential is selected on behalf of the producer. The server pins the
// preview's paths and target independent of editable ticket text.
function coordinate(q, tx, selected, preview, creator) {
  const { origin, payload, operation } = selected;
  const { project, priority, category } = origin;
  const title = label(operation.kind) + '冲突协调 · #' + origin.id + ' · ' + origin.title;
  const instructions = [
    '在本轮工作区协调文本冲突，保留后续需求的修改。请用 Git 查看下列每组提交之间的实际差异，按顺序反向应用，禁止重置主线或整文件覆盖。',
    '当前主线 ' + preview.head,
    ...payload.changes.map(c => '反向应用 ' + c.target + '..' + c.merged),
    '冲突文件\n' + preview.conflicts.join('\n'),
    '允许修改的文件\n' + preview.files.join('\n'),
  ].join('\n\n');
  ensure(instructions.length <= 20000, '协调范围过大，请按轮次分别处理');
  const t = tx.create({ project, priority, category, creator, title: title.slice(0, 160), description: instructions,
    acceptance: '说明每处冲突的取舍，核对目标需求和后续交付的功能，运行相应测试。制作人复核所有差异后才可验证合入。' });
  const resolve = { files: preview.files, head: preview.head, branch: payload.targetBranch };
  q.db.prepare('INSERT INTO history_drafts VALUES(?,?)').run(t.id, JSON.stringify({
    cwd: storedPath(payload.cwd), space: payload.space, operation: { ...operation, resolve },
  }));
  return { ticket: t.id, needsDispatch: true };
}

export async function reverseDelivery(board, action, body) {
  const { project } = body;
  const selected = board.store.control((q, tx) => selection(q, tx, body));
  board.previews ??= new Map();
  const previews = board.previews;
  for (const [key, entry] of previews) if (entry.expires < Date.now()) previews.delete(key);
  if (action === 'history-preview') {
    const references = selected.versions.filter(v => !v.repair && !selected.operation.jobs.includes(v.job))
      .map(v => ({ ticket: v.ticket, job: v.job, merged: v.merged,
        // Another task may have made the exact same edit first. Use both
        // manifests for warnings only. Git still determines the reversal.
        files: [...new Set([...(v.files ?? []), ...(v.plan.delta ?? [])])],
        dependency: v.dependsOn?.includes(selected.operation.ticket) }));
    const preview = await work('previewReverse', { ...selected.payload, references });
    const related = board.store.control(q => {
      const title = q.db.prepare('SELECT title FROM tickets WHERE id=?');
      const rows = preview.related.map(v => ({ ...v, title: title.get(v.ticket)?.title ?? '' }));
      // A no-change review has no merge interval of its own.
      const reviews = q.db.prepare(`SELECT v.ticket,v.job,t.title FROM versions v JOIN tickets t ON t.id=v.ticket
        WHERE v.project=? AND v.state='empty' AND t.status IN ('review','done')
          AND json_extract(v.data,'$.space')=? AND json_extract(v.data,'$.task.targetBranch')=?
          AND v.job=(SELECT job FROM events WHERE ticket=v.ticket AND action='submit' ORDER BY id DESC LIMIT 1)
          AND EXISTS (SELECT 1 FROM json_each(v.data,'$.dependsOn') WHERE value=?)`)
        .all(project, selected.payload.space, selected.payload.targetBranch, selected.operation.ticket);
      return rows.concat(reviews.map(v => ({ ...v, dependency: true, files: [] })));
    });
    const token = randomUUID();
    if (previews.size >= 32) previews.delete(previews.keys().next().value);
    previews.set(token, { key: selected.key, preview, expires: Date.now() + 600000 });
    return { ...preview, related, token, kind: selected.operation.kind, jobs: selected.operation.jobs };
  }
  const { actor, token } = body;
  const saved = previews.get(token);
  ensure(saved && selected.key === saved.key, '预览已过期或交付发生变化，请重新预览');
  ensure(typeof actor === 'string' && actor.trim() && actor.length <= 64 && !actor.includes('\0'), '请填写操作人', 400);
  if (body.resolve === true) {
    ensure(saved.preview.conflicts.length && saved.preview.canResolve, '仅支持文本冲突协调');
    const result = board.store.control((q, tx) => coordinate(q, tx, selected, saved.preview, actor.trim()));
    previews.delete(token);
    return result;
  }
  ensure(!saved.preview.conflicts.length, '存在冲突，请人工核对后重新预览');
  const order = board.store.control((q, tx) => {
    // A fresh waiter can depend on this very redo. It has no checkout or
    // reservation yet. Rework and repairs can still own the prior delivery.
    const busy = q.current().some(j => j.project === project && (j.status !== 'queued' ||
      j.repairOf || q.versions.get(j.id)?.parent || q.versions.failedBuild(j.ticket)));
    ensure(!busy && !board.active(project) && board.cleaning?.project !== project &&
      !q.writeBusy(body) && q.versions.lane()?.project !== project && !q.manual().some(j => j.project === project),
      '请等待项目的执行、验证和工作区整理完成后再操作');
    const current = selection(q, tx, body);
    ensure(current.key === saved.key, '交付已变化，请重新预览');
    const order = createDelivery(q, tx, current, saved.preview, actor.trim());
    q.fileWrites.add(project);
    return order;
  });
  previews.delete(token);
  board.writing.add(project);
  try {
    const prepared = await work('prepareReverse', { ...selected.payload, head: saved.preview.head,
      tree: saved.preview.tree, job: order.job });
    board.store.control((q, tx) => {
      const row = q.versions.get(order.job);
      ensure(row.state === 'reversing', '交付状态已变化');
      ensure(JSON.stringify(prepared.files) === JSON.stringify(saved.preview.files), '撤销范围与预览不一致');
      q.versions.edit(row, 'waiting', prepared, tx.now);
    });
    return order;
  } catch (error) {
    board.store.control((q, tx) => {
      const row = q.versions.get(order.job);
      if (row.state !== 'reversing') return;
      const reason = error.safe ? error.message : '工作区准备失败，请核对后重新预览';
      q.versions.edit(row, 'abandoned', { reason }, tx.now);
      q.versions.keep(row.ticket, []);
      tx.cancelOperation(row.ticket, actor, reason);
    });
    throw error;
  } finally {
    board.writing.delete(project);
    board.store.control(q => q.fileWrites.delete(project));
  }
}

export function recordOperation(q, tx, v, actor, commit) {
  const { kind, jobs, ticket } = v.operation;
  q.db.prepare('DELETE FROM history_drafts WHERE ticket=?').run(v.ticket);
  for (const job of jobs) {
    const source = q.versions.get(job);
    ensure(source?.ticket === ticket && source.state === 'merged' && source.project === v.project &&
      (kind === 'redo' ? source.undoneBy === v.operation.undo : !source.undoneBy), '关联的历史交付已变化');
    q.versions.edit(source, 'merged', { undoneBy: kind === 'undo' ? v.job : null }, tx.now);
  }
  tx.historyNote(ticket, actor, '已' + label(kind) + '交付 ' + jobs.map(j => '#' + j).join('、') +
    '（关联需求 #' + v.ticket + '）\n' + commit);
}
