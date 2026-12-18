import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { beginGit, commitGit } from './git.mjs';
import { ensure } from './queue.mjs';
import { readOnly, scopes } from './resources.mjs';

const key = path => process.platform === 'win32' ? path.toUpperCase() : path;
function owns(job, file) {
  return !readOnly(job) && (job.exclusive || !job.paths.length ||
    job.paths.some(path => key(file) === key(path) || key(file).startsWith(key(path) + '/')));
}

// Only touched paths need to survive a phase boundary. If another writer edits a file
// between grants, the next grant will protect it as an existing local change.
function stamp(cwd, file) {
  const stat = lstatSync(join(cwd, file), { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : 'deleted';
}

export function prepareGit(store, job, enabled) {
  if (!enabled) return null;
  const last = store.control(q => q.gitState(job.id));
  if (readOnly(job) || last?.phase === job.phase) return last || null;
  const base = beginGit(job.cwd);
  if (!base) {
    ensure(!last, '原有 Git 仓库已不可用');
    return null;
  }
  // Keep the original branch anchor, but date each write scope separately.
  // Old jobs without recorded scopes must keep their original strict check.
  const earlier = last ? last.base.grants ?? [{ head: last.base.head, paths: [] }] : [];
  base.grants = [...earlier, { head: base.head, paths: [...job.paths] }];
  const pending = new Map(last?.pending);
  if (last) {
    ensure(last.base.branch === base.branch, '工作期间 Git 分支发生变化');
    base.head = last.base.head;
    base.ignored = [...new Set([...last.base.ignored, ...base.ignored])];
    base.dirty = base.dirty.filter(file => {
      if (!pending.has(file) || !owns(job, file)) return true;
      if (pending.get(file) === stamp(job.cwd, file)) return false;
      pending.delete(file);
      return true;
    });
  }
  const state = { base, pending: [...pending], phase: job.phase };
  store.control(q => q.saveGit(job.id, state));
  return state;
}

export function gitGrant(job, state) {
  if (!state) return null;
  return {
    branch: state.base.branch,
    protected: state.base.dirty.filter(path => owns(job, path)),
    pending: state.pending.map(([path]) => path),
  };
}

// Called synchronously after the driver exits and before the scheduler releases the grant.
export function finishGit(q, job, state, result) {
  const files = result?.files ?? [];
  ensure(Array.isArray(files) && files.length <= 256, '请列出本次实际改动的文件，最多 256 项');
  if (!state) {
    ensure(!files.length, '本轮未启用 Git 代提交');
    return;
  }
  for (const file of files) {
    const [path] = scopes(job.cwd, [file]);
    ensure(owns(job, path), '提交文件不在当前写入授权内，请先申请对应文件锁');
  }
  const pending = new Map(state.pending);
  if (!readOnly(job)) {
    const current = beginGit(job.cwd);
    ensure(current && current.branch === state.base.branch, '工作期间 Git 仓库或分支发生变化');
    const existing = new Set(state.base.dirty.map(key));
    for (const file of pending.keys()) if (owns(job, file)) pending.delete(file);
    for (const file of current.dirty) {
      if (owns(job, file) && !existing.has(key(file))) pending.set(file, stamp(job.cwd, file));
    }
  }
  if (!result) return q.saveGit(job.id, { ...state, pending: [...pending] });
  const selected = new Set(files.map(path => key(path.replaceAll('\\', '/'))));
  ensure([...pending.keys()].every(path => selected.has(key(path))),
    '授权范围内仍有未列出的变更。请核对归属，保留写锁并在 files 中列出本任务的实际改动');
  if (files.length) {
    const title = job.title.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, ' ').trim();
    return commitGit(job.cwd, state.base, files, `QuestBoard #${String(job.ticket).padStart(3, '0')} ${title}`);
  }
}
