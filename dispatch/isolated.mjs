import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { legacyChannel, needsEditor } from './engines.mjs';
import { join } from 'node:path';
import { commitGit, manifest, records, refuse, status } from './git.mjs';
import { asset, key, readOnly, scopes } from './resources.mjs';
import { checkResolved, syncTask } from './sync.mjs';
import { advanceForAsset, checkAssetBase, checkPrerequisites, checkStandard, frozenTask, openPhaseTask, taskRepo } from './worktrees.mjs';

const owns = (job, file) => !readOnly(job) && (job.exclusive || job.paths.some(path =>
  key(file) === key(path) || key(file).startsWith(key(path) + '/')));

function stamp(dir, file) {
  const info = lstatSync(join(dir, file), { bigint: true, throwIfNoEntry: false });
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : 'deleted';
}

// A task can release a whole grant (including UE) without losing ownership of
// files prepared in it. Writes outside the grant are never silently included.
function auditPhase(job, task, initial, last, ending, opened) {
  const git = opened?.git ?? taskRepo(job.cwd, task);
  const state = opened?.state ?? status(git, { light: true });
  if (state.staged.length || state.ignored.length) refuse('工作区含暂存或隐藏修改，请先人工检查');
  const pending = new Map(last?.pending);
  const granted = new Set([...job.paths, ...(last?.assets ?? [])].map(key));
  const dirty = new Set(state.dirty);
  for (const path of new Set([...dirty, ...pending.keys()])) {
    scopes(task.path, [path]);
    const current = dirty.has(path) && stamp(task.path, path);
    if (pending.has(path) && current === pending.get(path)) continue;
    const resumed = !!last && last.phase === job.phase;
    if (!owns(job, path) || (!ending && !resumed)) refuse('任务目录出现本轮未获授权的改动：' + path);
    if (!job.ue && needsEditor([path], job.engineProfile)) {
      refuse(legacyChannel(job) ? 'UE 资产改动须在持有执行通道的阶段完成' : '资产改动须在持有编辑器通道的阶段完成');
    }
    if (current) pending.set(path, current);
    else pending.delete(path);
  }
  const assets = [...pending.keys()].filter(asset);
  // Only actual changes inside this grant may request a missing file lock.
  // An agent-supplied delivery list is never a source of authorization.
  const discovered = job.exclusive ? [] : assets.filter(path => !granted.has(key(path)));
  if (discovered.length) manifest(task.path, discovered);
  checkAssetBase(job.cwd, task, ending ? assets : [...new Set([...job.paths, ...assets])]);
  const gitState = { phase: job.phase, assets, pending: [...pending],
    base: initial ?? { branch: task.name, head: task.head, dirty: [], ignored: [] } };
  if (!ending) gitState.freeze = randomUUID();
  if (last?.resolving) {
    if (ending) checkResolved(git, task, last.resolving);
    else gitState.resolving = last.resolving;
  }
  return { git: gitState, discovered };
}

// Only carry edits already recorded by a completed phase. A new grant
// must not legitimize an external edit made while the task was waiting.
function verifyPending(task, last, dirty) {
  const pending = new Map(last?.pending);
  if (pending.size !== dirty.length) refuse('任务目录改动与上阶段记录不符，已保留现场');
  for (const path of dirty) {
    scopes(task.path, [path]);
    if (pending.get(path) !== stamp(task.path, path)) refuse('任务目录出现本轮未获授权的改动：' + path);
  }
}

// Verify the actual worktree after a rejected sync. A missing receipt, a
// staged or hidden edit, or an uncertain rollback must never unlock assets.
export function cleanReservations({ job, task, last }) {
  const requested = job.paths.filter(asset);
  if (!requested.length || !task || last?.base?.head !== task.head || last.base.branch !== task.name ||
      ![job.phase - 1, job.phase].includes(last.phase) || !Array.isArray(last.pending)) return [];
  const git = taskRepo(job.cwd, task);
  const state = status(git, { light: true });
  if (state.staged.length || state.ignored.length) return [];
  verifyPending(task, last, state.dirty);
  const ignored = records(git(['check-ignore', '-z', '--stdin'], requested.join('\0') + '\0', undefined, true));
  const changed = new Set([...ignored, ...state.dirty].map(key));
  return requested.filter(p => !changed.has(key(p)));
}

// Only the host can ask for synchronization. Existing services can continue
// calling startPhase with the original protocol while an upgrade is on disk.
export async function syncPhase({ job, version, last, force = false, expectedHead, resolve = false }) {
  const task = version.task;
  if (!job.dynamic || !task || version.parent || version.repair || version.operation ||
      version.files.length || !last || last.base?.head !== task.head || last.base.branch !== task.name ||
      !Array.isArray(last.pending) || task.head !== task.base) refuse('此工作区不支持自动同步，请核对执行记录');
  if (last.resolving) refuse('请在原会话中先解决工作区的文本冲突');
  const conflict = resolve && last.syncConflict;
  if (resolve && (!force || !job.isolated || job.ue || job.exclusive || !conflict?.head ||
      (expectedHead && conflict.head !== expectedHead) || !conflict.paths?.length ||
      job.paths.length !== conflict.paths.length || conflict.paths.some(p => !job.paths.includes(p)))) {
    refuse('冲突授权已变化，请重新同步');
  }
  const check = () => {
    for (const item of job.standards) checkStandard(job.cwd, task.path, item.path, item.name);
    scopes(task.path, job.paths);
  };
  let audited;
  try {
    const result = syncTask({
      cwd: job.cwd, task, paths: job.paths, standards: job.standards, force,
      expectedHead: conflict?.head ?? expectedHead, resolvePaths: conflict?.paths,
      verifyPending: dirty => verifyPending(task, last, dirty),
      afterSync({ task: fresh, dirty }) {
        check();
        const prior = new Set(last.pending.map(([p]) => p));
        if (dirty.some(p => !prior.has(p))) refuse('同步后出现未登记的任务改动，请核对工作区');
        const pending = dirty.map(p => [p, stamp(task.path, p)]);
        audited = auditPhase(job, fresh, undefined, { ...last, pending }, false);
        if (conflict) audited.git.resolving = conflict.paths;
      },
    });
    if (!audited) {
      if (result.task.head !== task.head) refuse('工作区同步核验未完成，请检查备份');
      check();
      audited = auditPhase(job, task, last.base, last, false);
    }
    return { task: result.task, ...audited, backup: result.backup, merged: result.merged };
  } catch (error) {
    try {
      const checked = error.restored?.head === task.head ? { ...last, pending: error.restored.pending } : last;
      error.verifiedClean = cleanReservations({ job, task, last: checked });
    } catch { /* Keep every lock if the original checkout cannot be verified. */ }
    throw error;
  }
}

export function startPhase({ job, version, last }) {
  const opened = !version.task && openPhaseTask({ ...version, standards: job.standards });
  let task = version.task ?? opened.task;
  const frozen = job.session && last?.freeze && last.phase === job.phase && frozenTask(job.cwd, task, last.freeze);
  if (frozen) {
    task = { ...task, head: frozen.head };
    last = undefined;
  }
  let base = last?.base;
  if (!frozen && version.task && !version.repair && !version.parent &&
      !version.files.length && last?.phase !== job.phase) {
    const fresh = advanceForAsset(job.cwd, task, job.paths, job.standards,
      dirty => verifyPending(task, last, dirty));
    if (fresh !== task) base = undefined;
    task = fresh;
  }
  if (version.task) {
    for (const item of job.standards) checkStandard(job.cwd, task.path, item.path, item.name);
  }
  scopes(task.path, job.paths);
  const result = auditPhase(job, task, base, last, false, opened);
  if (frozen) {
    result.recovered = frozen.files;
    result.discovered.push(...frozen.files.filter(asset));
  }
  return { task, ...result };
}

export function endPhase({ job, version, last, result, approved, requirements }) {
  const task = version.task;
  const { git: next, discovered } = auditPhase(job, task, last.base, last, true);
  if (!result) return { git: next, discovered };
  const files = result.files ?? [];
  if (!Array.isArray(files) || files.length > 256) refuse('请列出最多 256 项实际改动文件');
  const paths = files.length ? manifest(task.path, files) : [];
  const chosen = new Set(paths.map(key));
  if (chosen.size !== next.pending.length || next.pending.some(([p]) => !chosen.has(key(p)))) {
    refuse('交付清单与隔离目录改动不一致，请核对所有阶段的未提交文件');
  }
  if (!paths.length && !version.files.length && !version.parent && (version.repair || version.operation?.resolve))
    refuse('合并需求须实际修复问题后再交付，无解时请报告阻塞');
  if (requirements?.length) checkPrerequisites(taskRepo(job.cwd, task), requirements, task.targetBranch, task.head);
  // A direct delivery must acquire every lock before moving the task ref.
  // After the scheduler grants them, recheck the exact snapshot and main branch.
  if (approved) verifyPending(task, approved, next.pending.map(([path]) => path));
  else if (discovered.length) return { git: next, discovered };
  const title = job.title.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const tip = paths.length ? commitGit(task.path, next.base, paths,
    'QuestBoard #' + job.ticket + ' ' + title, {
      origin: job.cwd, freeze: last.freeze,
      confirm(head) {
        if (head !== task.head || next.pending.some(([path, expected]) => stamp(task.path, path) !== expected)) {
          refuse('生成提交期间文件或基准被修改，请重新核对');
        }
      },
    }) : task.head;
  return { git: next, tip, files: [...new Set([...version.files, ...paths])], requirements };
}
