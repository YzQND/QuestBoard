import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { asset, key, overlap, workspace, scopes } from './resources.mjs';
import { hash, manifest, records, refuse, repository, status } from './git.mjs';
import { checkCheckoutAccess } from './checkout-access.mjs';

const check = (ok, reason) => { if (!ok) refuse(reason); };
const oid = value => { check(hash.test(value), '工作区缺少有效版本'); return value; };
const headOf = git => oid(git(['rev-parse', '--verify', 'HEAD']).trim());
const refOf = git => git(['symbolic-ref', '--quiet', '--short', 'HEAD']).trimEnd();
const same = (a, b) => key(a) === key(b);
const changed = (git, from, to) => records(git(['diff', '--name-only', '--no-ext-diff',
  '--no-textconv', '--no-renames', '-z', oid(from), oid(to), '--']));

export function area(cwd, space) {
  check(/^[0-9a-f]{16}$/.test(space), '工作区标识无效');
  return resolve(cwd, '..', '.qb-' + space);
}

// Never allow paths from a request to choose a worktree or an alternate repository.
export function mainRepo(cwd) {
  check(workspace(cwd) === cwd, '工程路径已改变');
  const git = repository(cwd);
  check(!git(['config', '--name-only', '--get-regexp', '^merge\\..*\\.driver$'], undefined, undefined, true),
    '隔离模式暂不支持自定义合并驱动');
  return git;
}

export function audit(git) {
  const state = status(git, { light: true });
  check(!state.ignored.length, '请先关闭稀疏检出与跳过检查的索引标记');
  const entries = records(git(['ls-tree', '-r', '-z', state.head]));
  check(entries.every(e => /^100(644|755) blob /.test(e)), '隔离工作区暂不支持链接或子模块');
  const paths = entries.map(e => e.slice(e.indexOf('\t') + 1));
  if (paths.length) {
    const attrs = records(git(['check-attr', '--source=' + state.head, '-z', '--stdin', 'filter'], paths.join('\0') + '\0'));
    check(attrs.every((v, i) => i % 3 !== 2 || v === 'unspecified' || v === 'unset'),
      '工程含 LFS 或外部过滤器，无法保证独立检出内容完整，请使用原模式');
  }
  return state;
}

export function inspect({ cwd }) {
  const { head, branch } = audit(mainRepo(cwd));
  return { head, branch };
}

function folder(cwd, space, name) {
  const dir = area(cwd, space);
  if (!existsSync(dir)) mkdirSync(dir);
  check(lstatSync(dir).isDirectory() && same(realpathSync.native(dir), dir), '工作区根目录已被替换');
  const path = join(dir, name);
  if (existsSync(path)) check(same(realpathSync.native(path), path), '工作区不能经过联接');
  return path;
}

function createTree(git, path, head, branch) {
  check(!existsSync(path), '工作区已存在，保留现场，请核对目录');
  git(['worktree', 'add', '--quiet', ...(branch ? ['-b', branch] : ['--detach']), path, oid(head)],
    undefined, undefined, false, 15 * 60 * 1000);
}

function requireAncestor(git, base, head) {
  if (oid(base) === oid(head)) return;
  git(['merge-base', '--is-ancestor', base, head], undefined, undefined, true);
  check(!git.lastStatus, '主线或任务历史已改写，请核对原始基准');
}

// A repair belongs to the parent's target branch, even if another branch
// points at exactly the same commit when the operator dispatches the fix.
function checkBase(git, branch, head, task, repair) {
  if (repair?.job || repair?.targetBranch) check(repair.targetBranch === branch, '正式工程已切换分支，请切回原分支');
  if (task) check(task.targetBranch === branch, '正式工程已切换分支，无法继续这份交付');
  if (task || repair) requireAncestor(git, repair?.target ?? task.base, head);
}

export function openTask({ cwd, space, job, previous, repair, standards }) {
  const git = mainRepo(cwd);
  const { head, branch, dirty } = previous ? status(git, { light: true }) : audit(git);
  checkBase(git, branch, head, previous, repair);
  let task = previous;
  if (!task) {
    const start = repair ? oid(repair.seed) : head;
    for (const { path, name } of standards) {
      check(!dirty.includes(path) && git(['ls-tree', '-z', start, '--', path]),
        '请先将制作标准「' + name + '」提交到本次起始版本');
    }
    const path = folder(cwd, space, 'job-' + job);
    const name = 'questboard/' + space + '/' + job;
    createTree(git, path, start, name);
    task = { path, name, head: start, base: repair ? repair.target : start, targetBranch: branch };
  }
  const linked = taskRepo(cwd, task);
  check(!status(linked, { light: true }).dirty.length, '待恢复的任务目录存在外部修改，请先处理');
  for (const { path, name } of standards) {
    check(!dirty.includes(path), '请先提交选用的制作标准「' + name + '」');
    checkStandard(cwd, task.path, path, name);
  }
  return task;
}

export function checkStandard(cwd, path, file, name) {
  for (const root of [cwd, path]) scopes(root, [file]);
  const digest = root => createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  check(existsSync(join(path, file)) && digest(cwd) === digest(path), '分支中的制作标准「' + name + '」与本次选择不同');
}

export function taskRepo(cwd, task) {
  const git = repository(task.path, cwd);
  check(refOf(git) === task.name && headOf(git) === task.head, '任务分支或版本已被外部修改，保留现场');
  return git;
}

export function checkAssetBase(cwd, task, files) {
  const paths = files.filter(asset);
  if (!paths.length) return;
  const git = mainRepo(cwd);
  const state = status(git, { light: true });
  check(state.branch === task.targetBranch, '正式工程已切换分支，无法继续这份交付');
  const incoming = task.base === state.head ? [] : changed(git, task.base, state.head);
  const moved = [...state.dirty, ...state.ignored, ...incoming].map(key);
  const existing = [];
  for (const path of paths) {
    scopes(cwd, [path]);
    if (existsSync(join(cwd, path))) existing.push(path);
    const name = key(path);
    if (moved.some(other => overlap(name, other))) {
      refuse('正式工程中的资产已变化或存在未提交改动，已保留工作区：' + path);
    }
  }
  // Light status skips ignored, untracked files. Probe just the requested
  // paths so generated build directories never need a recursive scan.
  if (existing.length) {
    const [hidden] = records(git(['check-ignore', '-z', '--stdin'], existing.join('\0') + '\0', undefined, true));
    if (hidden) refuse('正式工程已有同名文件，请先核对：' + hidden);
  }
}

// Fast-forward the existing branch in place. Never stash, reset or replay
// the agent's files, which remain owned by the previous phase.
export function advanceForAsset(cwd, task, paths, standards, verifyPending) {
  const assets = paths.filter(asset);
  if (!assets.length) return task;
  const main = mainRepo(cwd);
  const state = status(main, { light: true });
  if (task.head === state.head) return task;
  const incoming = changed(main, task.base, state.head);
  const moved = new Set(incoming.map(key));
  if (!assets.some(p => moved.has(key(p)))) return task;
  const local = taskRepo(cwd, task);
  const next = audit(main);
  check(next.head === state.head && next.branch === state.branch, '主线正在更新，请稍后重试');
  const dirtyMain = new Set(next.dirty.map(key));
  check(task.head === task.base && next.branch === task.targetBranch && !assets.some(p => dirtyMain.has(key(p))),
    '资产等待期间基准已变化，已保留现场，请检查后重新派发');
  for (const item of standards) {
    check(!dirtyMain.has(key(item.path)) && main(['ls-tree', '-z', next.head, '--', item.path]),
      '所选制作标准有未提交修改，请先处理');
  }
  const initial = status(local, { light: true });
  check(!initial.staged.length && !initial.ignored.length, '工作区含暂存或隐藏修改，请先人工检查');
  verifyPending(initial.dirty);
  for (const path of initial.dirty) {
    const name = key(path);
    for (const other of moved) {
      if (overlap(name, other)) refuse('主线更新与任务改动冲突，已保留现场：' + path);
    }
  }
  // A new ignore rule must not hide a file from the final delivery manifest.
  const added = initial.changes.filter(c => c.flag === '??').map(c => c.path);
  if (added.length) {
    const ignored = records(main(['check-ignore', '-z', '--stdin'], added.join('\0') + '\0', undefined, true));
    if (ignored.length) refuse('主线忽略规则与任务改动冲突：' + ignored[0]);
  }
  // Catch a locked map before Git starts replacing other files in the task.
  const existing = incoming.filter(file => {
    scopes(task.path, [file]);
    return lstatSync(join(task.path, file), { throwIfNoEntry: false })?.isFile();
  });
  checkCheckoutAccess(task.path, existing, { task: true });
  local(['merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', '--no-edit', next.head],
    undefined, undefined, false, 900000);
  check(headOf(local) === next.head, '资产基准未能快进，请人工检查');
  return { ...task, base: next.head, head: next.head, refreshedFrom: task.head };
}

function pin(git, ref, tree, head, tip, message) {
  const parents = ['-p', oid(head)];
  if (tip !== head) parents.push('-p', oid(tip));
  const commit = oid(git(['commit-tree', oid(tree), ...parents, '-F', '-'], message + '\n').trim());
  // A detached integration commit must survive a restart, GC and a replan.
  git(['update-ref', ref + '/' + commit, commit]);
  return commit;
}

function conflictDetails(out) {
  const [first, ...rows] = out.split('\0');
  const names = new Set();
  for (const row of rows) {
    if (!row) break;
    const p = row.match(/^\d+ [a-f0-9]+ [123]\t(.+)$/s);
    if (p) names.add(p[1]);
  }
  return { tree: oid(first), conflicts: [...names] };
}

function plainChanges(git, from, to) {
  const raw = records(git(['diff', '--raw', '--no-ext-diff', '--no-textconv', '--no-renames', '-z', oid(from), oid(to), '--']));
  check(raw.length <= 2048, '合入文件过多，请拆分交付');
  const changes = [];
  for (let i = 0; i < raw.length; i += 2) {
    check(/^:(000000|100644|100755) (000000|100644|100755) /.test(raw[i]) && raw[i + 1],
      '交付含链接或子模块，请人工检查');
    changes.push({ file: raw[i + 1], added: raw[i].startsWith(':000000 ') });
  }
  return changes;
}

// Only inspect lines newly added by this candidate. A plain "======="
// heading in documentation is not evidence of a conflict.
export function checkMarkers(git, target, candidate, strict, paths = []) {
  const markers = strict ? '(<{7,}|>{7,}|[|]{7,}|={7,})' : '(<{7,}|>{7,}|[|]{7,})';
  const patch = git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0',
    '-G^' + markers + '([[:space:]]|$)', target, ...(candidate ? [candidate] : []), '--', ...paths]);
  check(!new RegExp('^\\+' + markers + '(?:\\s|$)', 'm').test(patch), '交付仍含冲突标记，请退回修改');
}

function checkScope(delta, allowed) {
  const extra = delta.filter(file => !allowed.has(file));
  check(!extra.length, '候选超出已登记的交付范围，请核对：' + extra.slice(0, 4).join('、'));
}

const scopeOf = (files, repair) => new Set([...files, ...(repair?.files ?? []), ...(repair?.conflicts ?? [])]);

export function plan({ cwd, space, id, ticket, task, tip, repair, files, operation }) {
  const git = mainRepo(cwd);
  const target = headOf(git);
  if (operation) check(target === task.base && (!operation.resolve ||
    (operation.resolve.head === target && operation.resolve.branch === task.targetBranch)),
    '主线已变化，请撤回本次交付并重新预览撤销或恢复');
  checkBase(git, refOf(git), target, task, repair);
  check(git(['rev-parse', '--verify', 'refs/heads/' + task.name]).trim() === oid(tip), '已交付的任务分支发生变化');
  requireAncestor(git, task.head, tip);
  const base = oid(git(['merge-base', target, tip]).trim());
  const history = git(['log', '--first-parent', '-n', '24', '--format=%H %s', base + '..' + target])
    .trim().slice(0, 6000);
  const touched = new Set(changed(git, base, target).map(key));
  const allowed = scopeOf(files, repair);
  const assets = [...allowed].filter(path => asset(path) && touched.has(key(path)));
  check(!assets.length, '两边都修改了二进制资产，需制作人选择版本，禁止自动覆盖：' + assets.slice(0, 4).join('、'));
  let candidate = tip, conflicts = [];
  if (target !== base) {
    // Avoid silently following a rename to a path the writer did not own.
    const out = git(['merge-tree', '--write-tree', '-z', '--messages', '-Xno-renames', target, tip], undefined, undefined, true);
    const conflict = git.lastStatus === 1;
    const result = conflictDetails(out);
    conflicts = result.conflicts;
    check(!conflict || conflicts.length, '合并冲突无法定位，请人工检查');
    if (conflict) {
      check(!repair, '合并需求仍然存在冲突，请制作人协调，已停止自动派生');
      const binary = records(git(['diff', '--numstat', '--no-ext-diff', '--no-textconv', '--no-renames', '-z', target, tip]))
        .filter(line => line.startsWith('-\t-\t')).map(line => line.slice(4));
      check(!conflicts.some(path => asset(path) || binary.includes(path)), '二进制冲突需要制作人确认保留的版本');
    }
    candidate = pin(git, 'refs/questboard/' + space + '/job-' + id, result.tree, target, tip,
      'QuestBoard #' + ticket + (conflict ? ' 冲突现场（禁止直接合入）' : ' 集成验证'));
  }
  const delta = plainChanges(git, target, candidate).map(change => change.file);
  checkScope(delta, allowed);
  if (!conflicts.length) checkMarkers(git, target, candidate, repair || operation?.resolve);
  let resolution;
  if (operation?.resolve) {
    const allowed = new Set(operation.resolve.files);
    check(delta.length && delta.every(path => allowed.has(path)), '协调结果超出已确认的文件范围，请撤回并重新预览');
    const stats = records(git(['diff', '--numstat', '--no-renames', '-z', target, candidate, '--']));
    check(!stats.some(row => row.startsWith('-\t-\t')), '协调结果包含二进制文件，请撤回并人工核对');
    const removed = records(git(['diff', '--diff-filter=D', '--name-only', '-z', '--no-renames', target, candidate, '--']));
    resolution = { touched: delta, tests: [], extra: [], removed, reasons: ['须核对 Agent 协调后的每一处差异'] };
  }
  if (repair) {
    const touched = plainChanges(git, repair.seed, tip).map(change => change.file);
    const sides = new Set([...repair.files, ...repair.conflicts, ...changed(git, repair.base, repair.target)].map(key));
    const tests = touched.filter(p => /(^|\/)(?:tests?|specs?|automation|\.github|\.gitlab|buildgraph)(?:\/|\.)|(?:tests?|spec)\.[^/]+$/i.test(p));
    const extra = touched.filter(p => !sides.has(key(p)));
    const removed = records(git(['diff', '--diff-filter=D', '--name-only', '-z', '--no-renames', repair.seed, tip, '--']));
    const reasons = [];
    if (tests.length) reasons.push('修改了测试或验证逻辑');
    if (extra.length) reasons.push('修改范围超出双方交付');
    if (removed.length) reasons.push('删除了冲突现场中的文件');
    if (!delta.length) reasons.push('修复结果与正式分支内容一致');
    resolution = { touched, tests, extra, removed, reasons };
  }
  return { base, target, tip, candidate, conflicts, history, delta, resolution };
}

function checkoutState(path, cwd, expected) {
  const git = repository(path, cwd);
  const state = status(git, { detached: true, light: true });
  check(state.branch === '(detached)' && !state.ignored.length && !state.dirty.length,
    '验证目录存在改动或索引异常，已保留现场。请将需要交付的改动转回任务后重新验证');
  if (expected) check(state.head === oid(expected), '验证目录版本已变化，请重新载入');
  return git;
}

export function advancedTarget({ cwd, task, plan }) {
  const git = mainRepo(cwd);
  if (refOf(git) !== task.targetBranch) return;
  const head = headOf(git);
  if (head === plan.target || head === plan.candidate) return;
  git(['merge-base', '--is-ancestor', oid(plan.target), head], undefined, undefined, true);
  return git.lastStatus === 0 ? head : undefined;
}

function checkTarget(git, head, target) {
  if (head === target) return;
  // Rebuild only on the original branch moving forward. Never follow a reset.
  git(['merge-base', '--is-ancestor', oid(target), oid(head)], undefined, undefined, true);
  check(git.lastStatus === 0, '主线已变化，历史已改写，请核对目标分支');
  refuse('主线已变化，请重新组合并验证', 'retarget');
}

function assertTarget(git, task, target) {
  check(refOf(git) === task.targetBranch, '正式工程分支已切换');
  checkTarget(git, headOf(git), target);
}

export function loadVerification({ cwd, space, task, plan }) {
  const git = mainRepo(cwd);
  assertTarget(git, task, plan.target);
  const path = folder(cwd, space, 'verify');
  if (!existsSync(path)) createTree(git, path, plan.candidate);
  else {
    const checkGit = checkoutState(path, cwd);
    checkGit(['checkout', '--quiet', '--detach', '--no-overwrite-ignore', oid(plan.candidate)],
      undefined, undefined, false, 15 * 60 * 1000);
  }
  checkoutState(path, cwd, plan.candidate);
  assertTarget(git, task, plan.target);
  return path;
}

export function confirmVerification({ cwd, space, task, plan }) {
  checkoutState(folder(cwd, space, 'verify'), cwd, plan.candidate);
  assertTarget(mainRepo(cwd), task, plan.target);
}

export function publish({ cwd, task, plan, files, repair, operation, evidence, engineProfile }) {
  const git = mainRepo(cwd);
  const { target, tip, candidate, conflicts } = plan;
  check(!conflicts.length && evidence?.candidate === oid(candidate) && evidence?.target === oid(target),
    '该版本尚未验证，不能合入');
  check(git(['rev-parse', '--verify', 'refs/heads/' + task.name]).trim() === oid(tip), '任务分支已变化，请重新核对');
  const state = status(git, { light: true });
  check(!state.ignored.length && !state.dirty.length, '正式工程有本地改动或隐藏的索引项，已暂停合入，不会修改或暂存这些文件');
  checkBase(git, state.branch, target, task, repair);
  // If the process stopped after fast-forward but before SQLite persisted the
  // receipt, retrying the same approved candidate only reconciles that receipt.
  if (state.head === candidate) return candidate;
  checkTarget(git, state.head, target);
  const changes = plainChanges(git, target, candidate);
  checkScope(changes.map(change => change.file), scopeOf(files, repair));
  checkMarkers(git, target, candidate, repair || operation?.resolve);
  const existing = [];
  for (const { file, added } of changes) {
    manifest(cwd, [file]);
    if (added) check(!existsSync(join(cwd, file)), '正式工程已有同名文件，请先核对：' + file);
    else existing.push(file);
  }
  // A fast-forward updates the working files before advancing the branch.
  // Check every replacement and deletion before Git can write the first file.
  checkCheckoutAccess(cwd, existing, { engineProfile });
  const locks = ['index.lock', 'HEAD.lock', 'refs/heads/' + state.branch + '.lock'];
  if (locks.some(file => existsSync(join(git.dir, file)))) refuse('Git 仓库正被占用，请等待其他 Git 操作结束后重试', 'retry');
  assertTarget(git, task, target);
  let failed;
  try {
    git(['merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', '--no-edit', candidate], undefined, undefined, false, 900000);
  } catch (error) {
    failed = error;
  }

  // Another process can still reopen a file after the probe. Never reset the
  // worktree: even a change inside the delivery may belong to the producer.
  const after = status(git, { light: true });
  if (after.dirty.length || after.ignored.length) {
    refuse('合入后检查发现正式工程有 ' + (after.dirty.length + after.ignored.length) +
      ' 处本地变更或索引异常，可能已写入部分文件。请先与候选 ' + candidate.slice(0, 10) + ' 核对，勿直接提交或丢弃。');
  }
  if (failed && after.head === target && after.branch === task.targetBranch) throw failed;
  check(after.head === candidate && after.branch === task.targetBranch, failed
    ? 'Git 快进合入失败，请检查正式工程的文件占用、写入权限、磁盘空间和分支状态。'
    : '正式分支或提交号未能确认，需人工检查');
  return candidate;
}

// Git normally removes ignored files too. Only offer to reclaim a verified
// private worktree with no extra contents. Never remove its branch or commits.
export function retireTask({ cwd, space, task, tip }) {
  const git = mainRepo(cwd);
  const root = area(cwd, space);
  const id = task.name.split('/').at(-1);
  check(/^[1-9]\d*$/.test(id) && task.name === 'questboard/' + space + '/' + id &&
    same(task.path, join(root, 'job-' + id)) && same(realpathSync.native(root), root) &&
    same(realpathSync.native(task.path), task.path), '工作区路径或标识已变化，禁止回收');
  const linked = taskRepo(cwd, { ...task, head: oid(tip || task.head) });
  const clean = () => {
    const snapshot = status(linked);
    check(!snapshot.dirty.length && !snapshot.ignored.length && snapshot.head === (tip || task.head) &&
      snapshot.branch === task.name, '工作区存在改动、未跟踪或忽略的文件，已保留。请先检查缓存、产物和原始资源');
  };
  function verify(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      const stat = lstatSync(child);
      if (stat.isDirectory() && same(realpathSync.native(child), child)) verify(child);
      else check(stat.isFile() && stat.nlink === 1, '工作区存在链接或特殊文件，禁止回收');
    }
  }
  clean();
  verify(task.path);
  clean();
  git(['worktree', 'remove', '--', task.path], undefined, undefined, false, 900000);
  check(!existsSync(task.path), '工作区未完全回收，请人工核对');
  return { branch: task.name };
}
