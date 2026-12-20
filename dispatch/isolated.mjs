import { lstatSync } from 'node:fs';
import { legacyChannel, needsEditor } from './engines.mjs';
import { join } from 'node:path';
import { commitGit, manifest, refuse, status } from './git.mjs';
import { asset, key, readOnly, scopes } from './resources.mjs';
import { advanceForAsset, checkAssetBase, checkStandard, openTask, taskRepo } from './worktrees.mjs';

const owns = (job, file) => !readOnly(job) && (job.exclusive || job.paths.some(path =>
  key(file) === key(path) || key(file).startsWith(key(path) + '/')));

function stamp(dir, file) {
  const info = lstatSync(join(dir, file), { bigint: true, throwIfNoEntry: false });
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') : 'deleted';
}

// A task can release a whole grant (including UE) without losing ownership of
// files prepared in it. Writes outside the grant are never silently included.
function auditPhase(job, task, initial, last, ending) {
  const git = taskRepo(job.cwd, task);
  const state = status(git, { light: true });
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

export function startPhase({ job, version, last }) {
  let task = version.task ?? openTask({ ...version, standards: job.standards });
  let base = last?.base;
  if (version.task && !version.repair && !version.parent &&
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
  return { task, ...auditPhase(job, task, base, last, false) };
}

export function endPhase({ job, version, last, result, approved }) {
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
  if (!paths.length && !version.parent && version.repair) refuse('合并需求须实际修复问题后再交付，无解时请报告阻塞');
  // A direct delivery must acquire every lock before moving the task ref.
  // After the scheduler grants them, recheck the exact snapshot and main branch.
  if (approved) verifyPending(task, approved, next.pending.map(([path]) => path));
  else if (discovered.length) return { git: next, discovered };
  const title = job.title.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const tip = paths.length ? commitGit(task.path, next.base, paths,
    'QuestBoard #' + job.ticket + ' ' + title, {
      origin: job.cwd,
      confirm(head) {
        if (head !== task.head || next.pending.some(([path, expected]) => stamp(task.path, path) !== expected)) {
          refuse('生成提交期间文件或基准被修改，请重新核对');
        }
      },
    }) : task.head;
  return { git: next, tip, files: [...new Set([...version.files, ...paths])] };
}
