import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hash, manifest, records, refuse, status } from './git.mjs';
import { asset, key } from './resources.mjs';
import { mainRepo, openTask, retireTask } from './worktrees.mjs';

const check = (ok, reason) => { if (!ok) refuse(reason); };
const diff = (git, format, from, to) => records(git(['diff', format, '-z',
  '--no-renames', '--no-ext-diff', '--no-textconv', from, to, '--']));

function delta(git, cwd, from, to) {
  const rows = diff(git, '--raw', from, to);
  const files = [];
  for (let i = 0; i < rows.length; i += 2) {
    const match = /^:(000000|100644|100755) (000000|100644|100755) \w+ \w+ ([AMD])$/.exec(rows[i]);
    check(match && rows[i + 1], '撤销或恢复范围含链接、子模块或未知文件类型，请人工检查');
    const [path] = manifest(cwd, [rows[i + 1]]);
    files.push({ path, added: match[3] === 'A', removed: match[3] === 'D', structural: match[1] !== match[2] });
  }
  return files;
}

// Only accept a real interval of the current mainline. A task tip or second
// parent of an integration commit is not the state just before publication.
function intervals(git, cwd, history, changes) {
  check(Array.isArray(changes) && changes.length, '没有可撤销或恢复的交付');
  const seen = new Set();
  return changes.map(({ target, merged, inverse }) => {
    check(hash.test(target) && hash.test(merged) && history.get(target) > history.get(merged),
      '合入前后版本不属于当前主线，或历史已被改写');
    check(!seen.has(merged), '同一次合入不能重复撤销或恢复');
    seen.add(merged);
    const [from, to] = inverse ? [target, merged] : [merged, target];
    return { from, to, files: delta(git, cwd, from, to) };
  });
}

function unsafeOverlap(git, from, to, shared) {
  if (!shared.length) return [];
  const binary = new Set(diff(git, '--numstat', from, to)
    .filter(row => row.startsWith('-\t-\t')).map(row => row.slice(4)));
  // Even with external drivers disabled, the built-in 'union' driver can
  // silently keep both sides of competing edits. Require the text driver.
  const attrs = records(git(['check-attr', '-z', '--stdin', 'merge'], shared.map(f => f.path).join('\0') + '\0'));
  return shared.filter(({ path, structural }, i) => structural || asset(path) || binary.has(path) ||
    !['unspecified', 'set', 'text'].includes(attrs[i * 3 + 2])).map(f => f.path);
}

function clean(git) {
  const state = status(git, { light: true });
  check(!state.dirty.length && !state.ignored.length, '正式工程有本地改动或隐藏的索引项，请处理后再预览撤销或恢复');
  return state;
}

function checkResult(git, cwd, tree, result) {
  const paths = result.map(f => f.path);
  check(new Set(paths.map(key)).size === paths.length, '撤销或恢复含仅大小写不同的文件，请人工核对');
  for (const { added, path } of result) {
    if (added) check(!existsSync(join(cwd, path)), '正式工程已有同名文件，请先核对：' + path);
  }
  // Historical deletions may restore a file which is absent from today's
  // main checkout. Its filter would be invisible to a scan of HEAD alone.
  const attrs = records(git(['check-attr', '--source=' + tree, '-z', '--stdin', 'filter'], paths.join('\0') + '\0'));
  check(attrs.length === 3 * paths.length && attrs.every((v, i) => i % 3 !== 2 || v === 'unspecified' || v === 'unset'),
    '撤销或恢复含 LFS 或外部过滤器文件，请人工核对');
}

// Compute the result entirely from Git objects. In particular a later round
// of the same ticket is already reversed in 'tree' when comparing an earlier
// round. No checkout, branch, index, or user file changes during preview.
function simulate(git, { cwd, changes, head: expected, targetBranch, references = [] }) {
  const { head, branch } = clean(git);
  check(!expected || expected === head, '主线已变化，请重新预览撤销或恢复范围');
  check(!targetBranch || branch === targetBranch, '正式工程已切换分支，请切回原分支');
  const history = new Map(git(['rev-list', '--first-parent', head]).trim().split('\n').map((id, i) => [id, i]));
  const steps = intervals(git, cwd, history, changes);
  const requested = new Set(steps.flatMap(step => step.files.map(file => file.path)));
  const overlap = new Set();
  let tree = head, conflicts = [], textConflict = false;
  for (const { from, to, files } of steps) {
    if (!files.length) continue;
    const later = new Set(diff(git, '--name-only', from, tree).map(key));
    const shared = files.filter(f => later.has(key(f.path)));
    for (const { path } of shared) overlap.add(path);
    conflicts = unsafeOverlap(git, from, to, shared);
    if (conflicts.length) break;
    const [next, ...unmerged] = records(git(['merge-tree', '--write-tree', '--name-only', '--no-messages',
      '-z', '-Xno-renames', '--merge-base=' + from, tree, to], undefined, undefined, true));
    check(hash.test(next) && (!git.lastStatus || unmerged.length), '无法定位撤销或恢复冲突，请人工核对');
    if (unmerged.length) {
      conflicts = unmerged;
      textConflict = true;
      break;
    }
    tree = next;
  }
  const result = conflicts.length ? [] : delta(git, cwd, head, tree);
  check(result.every(({ path }) => requested.has(path)), '撤销或恢复涉及原交付之外的路径，请人工检查');
  const files = conflicts.length ? [...requested] : result.map(f => f.path);
  check(files.length, '撤销或恢复后没有实际文件变化，请核对历史记录');
  check(files.length <= 1024, '撤销或恢复文件过多，请分轮操作');
  if (!conflicts.length) checkResult(git, cwd, tree, result);
  // Only compare jobs that were actually merged later on this branch.
  // Concurrent dispatch numbers need not match Git integration order.
  const laterThan = new Map();
  for (const [i, step] of steps.entries()) {
    for (const { path } of step.files) laterThan.set(key(path),
      Math.max(laterThan.get(key(path)) ?? 0, history.get(changes[i].merged)));
  }
  const related = [];
  for (const entry of references) {
    const paths = entry.files.filter(path => history.get(entry.merged) < laterThan.get(key(path)));
    if (paths.length) related.push({ ticket: entry.ticket, job: entry.job, files: paths });
  }
  const canResolve = textConflict && files.length <= 256 && files.every(path => !asset(path)) &&
    steps.every(({ from, to }) => !diff(git, '--numstat', from, to).some(row => row.startsWith('-\t-\t')));
  return { tree: conflicts.length ? null : tree, head, branch, files, conflicts, canResolve, related, overlap: [...overlap],
    assets: files.filter(asset), removed: result.filter(f => f.removed).map(f => f.path) };
}

export function previewReverse(options) {
  return simulate(mainRepo(options.cwd), options);
}

export function checkUnpublished({ cwd, task, tip }) {
  const git = mainRepo(cwd);
  check(hash.test(tip), '交付缺少有效的提交号');
  git(['merge-base', '--is-ancestor', tip, 'refs/heads/' + task.targetBranch], undefined, undefined, true);
  check(git.lastStatus === 1, '此提交已进入目标分支或无法确认，请核对并重试合入以同步记录');
}

export function prepareReverse(options) {
  const { cwd, space, job, head, changes } = options;
  check(Number.isSafeInteger(job) && job > 0 && hash.test(head), '缺少有效的任务号或主线预览版本');
  const git = mainRepo(cwd);
  const { tree, files, conflicts, branch } = simulate(git, options);
  check(!conflicts.length, '撤销或恢复存在冲突，请人工处理：' + conflicts.slice(0, 4).join('、'));
  check(options.tree === undefined || options.tree === tree, '撤销或恢复结果已变化，请重新预览');
  const message = 'QuestBoard #' + job + ' · ' + (options.redo ? 'Redo' : 'Undo') +
    '\n\n' + changes.map(c => c.target + ' → ' + c.merged).join('\n') + '\n';
  const tip = git(['commit-tree', tree, '-p', head, '-F', '-'], message).trim();
  check(hash.test(tip), '无法确认撤销或恢复提交');
  // Reuse the seeded worktree path so even a successful dry run does not
  // need to mutate an existing task. The normal validation gate owns publish.
  const task = openTask({ cwd, space, job, repair: { seed: tip, target: head }, standards: [] });
  const current = status(git, { light: true });
  if (current.dirty.length || current.ignored.length || current.head !== head ||
      current.branch !== branch || task.targetBranch !== branch) {
    retireTask({ cwd, space, task, tip });
    refuse('准备期间主线已变化，请重新预览撤销或恢复范围');
  }
  return { task, tip, files };
}
