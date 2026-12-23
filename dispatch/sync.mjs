import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { checkCheckoutAccess } from './checkout-access.mjs';
import { hash, manifest, records, refuse, status } from './git.mjs';
import { asset, key, overlap, scopes } from './resources.mjs';
import { area, audit, checkMarkers, checkStandard, mainRepo, taskRepo } from './worktrees.mjs';

const check = (ok, message) => { if (!ok) refuse(message); };
const inspect = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const real = path => !relative(path, realpathSync.native(path));
const input = paths => paths.join('\0') + '\0';
const light = { light: true };
const drift = '同步期间文件或版本已变化，请人工核对';
const same = (a, b) => a.length === b.length && a.every(p => b.includes(p));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

const fingerprint = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');

function stamp(path) {
  const s = inspect(path);
  if (!s) return 'deleted';
  check(s.isFile() && s.nlink === 1n && real(path), '同步路径中存在非普通文件或链接');
  return fingerprint(s);
}

function rootOf(cwd, task) {
  const id = /^questboard\/([a-f0-9]{16})\/([1-9]\d*)$/.exec(task.name);
  check(id && hash.test(task.base) && task.head === task.base, '任务基准不支持工作区同步');
  const root = area(cwd, id[1]);
  check(task.path === join(root, 'job-' + id[2]) && real(root) && real(task.path), '工作区路径或绑定已变化');
  return root;
}

function temporary(root, task) {
  let dir = root;
  for (const name of ['sync-backups', 'job-' + task.name.split('/').at(-1)]) {
    dir = join(dir, name);
    if (!inspect(dir)) mkdirSync(dir, { mode: 0o700 });
    check(inspect(dir)?.isDirectory() && real(dir) && !existsSync(join(dir, '.git')), '同步备份目录不安全');
  }
  const backup = mkdtempSync(join(dir, 'sync-'));
  const stage = join(backup, 'scratch');
  mkdirSync(stage);
  return { backup, stage };
}

const diff = (git, from, to, format) => records(git(['diff', format, '--no-abbrev', '-z', '--no-renames',
  '--no-ext-diff', '--no-textconv', from, to, '--']));

function incoming(main, from, to) {
  const raw = diff(main, from, to, '--raw');
  const updates = [];
  for (let i = 0; i < raw.length; i += 2) {
    const m = /^:(000000|100644|100755) (000000|100644|100755) ([0-9a-f]+) ([0-9a-f]+) ([AMD])$/.exec(raw[i]);
    check(m && raw[i + 1], '主线含链接、子模块或未知文件状态，不能自动同步');
    updates.push({ name: raw[i + 1], type: m[5], plain: m[1] === m[2], base: m[3], next: m[4] });
  }
  check(new Set(updates.map(f => key(f.name))).size === updates.length, '主线含仅大小写不同的路径，请人工核对');
  return updates;
}

function localState(local, task) {
  const state = status(local, light);
  check(state.head === task.head && state.branch === task.name, drift);
  check(!state.ignored.length && !state.staged.length, '工作区含暂存或隐藏修改，请先人工检查');
  return state;
}

function textFile(path, name) {
  const info = inspect(path);
  check(info?.isFile(), '冲突文件缺失或类型已变化：' + name);
  check(info.size <= 16n * 1024n * 1024n, '文件过大，无法安全合并：' + name);
  const bytes = readFileSync(path);
  check(isUtf8(bytes) && !bytes.includes(0), '二进制或非 UTF-8 文本冲突：' + name);
  return bytes;
}

function validateOverlap(local, shared) {
  if (!shared.length) return;
  const attrs = records(local(['check-attr', '-z', '--stdin', 'merge', 'diff', 'filter', 'working-tree-encoding'],
    input(shared.map(f => f.name))));
  for (const [i, f] of shared.entries()) {
    const values = attrs.slice(i * 12, i * 12 + 12);
    check(!asset(f.name) && f.plain && f.type === 'M' && f.before !== 'deleted' &&
      ['unspecified', 'set', 'text'].includes(values[2]) && ['unspecified', 'set'].includes(values[5]) &&
      ['unspecified', 'unset'].includes(values[8]) && ['unspecified', 'unset'].includes(values[11]),
    '资产、路径或二进制改动冲突，已保留现场：' + f.name);
    f.original = digest(textFile(f.path, f.name));
    for (const oid of [f.base, f.next]) {
      check(Number(local(['cat-file', '-s', oid])) <= 16 * 1024 * 1024, '文件过大，无法安全合并：' + f.name);
      check(!/[\0\ufffd]/.test(local(['cat-file', 'blob', oid])), '二进制或非 UTF-8 文本冲突：' + f.name);
    }
  }
}

// The temporary index contains only overlapping, already authorized edits.
// It never stages a new file, other pending work or an ignored asset.
function combine(local, from, to, shared, scratch, resolvePaths) {
  if (!shared.length && !resolvePaths) return { tree: to, edits: [] };
  check(shared.length, '冲突文件已变化，请重新同步');
  validateOverlap(local, shared);
  const names = shared.map(f => f.name);
  local(['read-tree', from], undefined, scratch);
  local(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], input(names), scratch);
  const ours = local(['write-tree'], undefined, scratch).trim();
  check(hash.test(ours) && same(diff(local, from, ours, '--name-only'), names), '待合并的任务改动不一致');
  const [tree, ...conflicts] = records(local(['merge-tree', '--write-tree', '--name-only', '--no-messages',
    '-z', '-Xno-renames', '--merge-base=' + from, ours, to], undefined, undefined, true));
  check(hash.test(tree) && !!local.lastStatus === !!conflicts.length, '无法核对文本合并结果');
  const edits = diff(local, to, tree, '--name-only');
  check(edits.every(name => names.includes(name)), '合并结果超出任务授权范围');
  // The operator can reopen this exact three-way conflict in the task branch.
  // Never install a binary fallback, a structural conflict or a different set.
  if (conflicts.length) {
    check(conflicts.length <= 32 && conflicts.every(name => edits.includes(name) &&
      /^<<<<<<< [^\n]*\n[\s\S]*?^=======\r?\n[\s\S]*?^>>>>>>> /m.test(local(['cat-file', 'blob', tree + ':' + name]))),
    '超出可协调范围或缺少文本冲突标记，已保留现场');
    if (!resolvePaths) throw Object.assign(new Error('主线更新与任务文本冲突，已保留现场：' +
      conflicts.slice(0, 4).join('、')), { safe: true, syncConflict: { head: to, paths: conflicts } });
  }
  if (resolvePaths) check(same(conflicts, resolvePaths), '冲突文件已变化，请重新同步');
  return { tree, edits };
}

export function checkResolved(git, task, paths) {
  for (const name of paths) textFile(join(task.path, name), name);
  checkMarkers(git, task.head, null, true, paths);
}

function confirmMain(main, task, head) {
  const current = status(main, light);
  check(current.branch === task.targetBranch && current.head === head, '正式工程分支或版本已变化');
  check(!current.dirty.length && !current.ignored.length, '正式工程有本地改动或隐藏索引，请先处理');
}

function savePending(backup, task, head, pending, merged) {
  for (const [name, before] of pending) {
    if (before === 'deleted') continue;
    const src = join(task.path, name), dest = join(backup, 'files', name);
    mkdirSync(dirname(dest), { recursive: true });
    check(real(dirname(dest)) && stamp(src) === before, drift);
    copyFileSync(src, dest, constants.COPYFILE_EXCL);
    check(stamp(src) === before && inspect(dest)?.size === inspect(src)?.size, drift);
    if (merged.includes(name) && inspect(src).size <= 16n * 1024n * 1024n) {
      check(readFileSync(src).equals(readFileSync(dest)) && stamp(src) === before, drift);
    }
  }
  writeFileSync(join(backup, 'manifest.json'), JSON.stringify({ branch: task.name, from: task.head,
    to: head, pending: [...pending], merged }, null, 2), { flag: 'wx', flush: true });
}

// Materialize only the changed paths with Git's checkout conversions. The
// real index must end at the new main commit, never at the temporary tree.
function stageChanges(local, head, tree, updates, stage) {
  const index = join(stage, 'next.index'), scratch = join(stage, 'temporary.index');
  const output = join(stage, 'out');
  mkdirSync(output);
  // One-tree merge retains cached stat data for unchanged entries. A blank
  // index makes every --no-optional-locks status reread the whole UE checkout.
  copyFileSync(join(local.dir, 'index'), index, constants.COPYFILE_EXCL);
  local(['read-tree', '-m', '-i', head], undefined, index);
  check(local(['write-tree'], undefined, index).trim() === local(['rev-parse', head + '^{tree}']).trim(),
    '同步索引与正式版本不符');
  if (tree !== head) local(['read-tree', tree], undefined, scratch);
  const writes = updates.filter(f => f.type !== 'D').map(f => f.name);
  if (writes.length) local(['checkout-index', '-z', '--stdin', '--prefix=' + output.replaceAll('\\', '/') + '/'],
    input(writes), tree === head ? index : scratch, false, 900000);
  for (const f of updates) {
    f.saved = join(stage, 'old', f.name);
    mkdirSync(dirname(f.saved), { recursive: true });
    if (f.type === 'D') continue;
    f.source = join(output, f.name);
    f.staged = stamp(f.source);
    check(f.staged !== 'deleted', '无法生成工作区同步结果');
  }
  return index;
}

function restoreFiles(task, applied, dirs) {
  const restored = new Map();
  for (const f of applied.reverse()) {
    scopes(task.path, [f.name]);
    check(stamp(f.path) === f.installed, drift);
    if (f.before !== 'deleted') check(stamp(f.saved) === f.savedStamp, drift);
    if (f.installed !== 'deleted') unlinkSync(f.path);
    if (f.before !== 'deleted') {
      copyFileSync(f.saved, f.path, constants.COPYFILE_EXCL);
      if (f.original) {
        const before = stamp(f.path);
        check(digest(textFile(f.path, f.name)) === f.original && stamp(f.path) === before, drift);
        restored.set(f.name, before);
      }
    }
  }
  for (const path of dirs.reverse()) {
    check(real(path), drift);
    rmdirSync(path);
  }
  return restored;
}

function install(task, updates, applied, dirs) {
  for (const f of updates) {
    scopes(task.path, [f.name]);
    check(stamp(f.path) === f.before && real(dirname(f.saved)), drift);
    if (f.before === 'deleted') {
      const absent = [];
      for (let dir = dirname(f.path); dir !== task.path && !inspect(dir); dir = dirname(dir)) absent.push(dir);
      for (const dir of absent.reverse()) {
        mkdirSync(dir);
        dirs.push(dir);
      }
    }
    // exFAT can change the inode on rename. Keep the original handle open
    // and match each path to that handle on its own side of the move.
    const fd = f.before === 'deleted' ? null : openSync(f.path, 'r');
    try {
      const before = fd === null ? null : fstatSync(fd, { bigint: true });
      if (before) {
        check(fingerprint(before) === f.before, drift);
        renameSync(f.path, f.saved);
      }
      f.installed = 'deleted';
      applied.push(f);
      if (before) {
        f.savedStamp = stamp(f.saved);
        const moved = fstatSync(fd, { bigint: true });
        check(fingerprint(moved) === f.savedStamp && moved.dev === before.dev &&
          moved.size === before.size && moved.mtimeNs === before.mtimeNs, drift);
      }
    } finally {
      if (fd !== null) closeSync(fd);
    }
    if (f.original) check(digest(textFile(f.saved, f.name)) === f.original, drift);
    if (f.source) {
      check(stamp(f.source) === f.staged, drift);
      copyFileSync(f.source, f.path, constants.COPYFILE_EXCL);
      f.installed = stamp(f.path);
      if (f.original) check(textFile(f.source, f.name).equals(textFile(f.path, f.name)), drift);
    }
  }
}

// A branch CAS and a private replacement index are scoped to the linked
// checkout. Keep index.lock through the caller's post-sync permission audit.
export function syncTask({ cwd, task, paths = [], standards = [], force = false, expectedHead, resolvePaths,
  verifyPending, afterSync }) {
  const root = rootOf(cwd, task);
  const main = mainRepo(cwd);
  const { head, branch } = status(main, light);
  check(!expectedHead || expectedHead === head, '主线版本已变化，请重新核对');
  if (resolvePaths) check(force && expectedHead && head !== task.head, '冲突基准已变化，请重新同步');
  check(branch === task.targetBranch, '正式工程已切换分支');
  if (head === task.head && !force) return { task };
  if (task.head !== head) {
    main(['merge-base', '--is-ancestor', task.head, head], undefined, undefined, true);
    check(!main.lastStatus, '主线历史已改写，不能同步');
  }
  const local = taskRepo(cwd, task);
  const initial = localState(local, task);
  const updates = incoming(main, task.head, head);
  const requested = [...paths, ...initial.dirty].map(key);
  if (!force && !updates.some(f => requested.some(path => overlap(key(f.name), path)))) return { task };
  confirmMain(main, task, head);
  check(audit(main).head === head, drift);
  check(!existsSync(join(local.dir, 'locked')), '工作区已被锁定');
  check(typeof verifyPending === 'function', '缺少工作区改动授权检查');
  verifyPending(initial.dirty);
  const pending = new Map(initial.dirty.map(name => {
    check(!/(^|\/)\.gitignore$/i.test(name), '任务忽略规则已变化，请人工核对');
    manifest(task.path, [name]);
    return [name, stamp(join(task.path, name))];
  }));
  if (pending.size) {
    const [ignored] = records(main(['check-ignore', '--no-index', '-z', '--stdin'], input([...pending.keys()]), undefined, true));
    if (ignored) refuse('主线忽略规则与任务改动冲突：' + ignored);
  }
  for (const { path } of standards) {
    check(!pending.has(path) && main(['ls-tree', '-z', head, '--', path]), '所选制作标准已变化或缺失');
  }
  if (head === task.head) {
    let backup;
    if (pending.size) {
      const dir = temporary(root, task);
      backup = dir.backup;
      savePending(backup, task, head, pending, []);
      rmdirSync(dir.stage);
      verifyPending(localState(local, task).dirty);
    }
    const result = { task, dirty: initial.dirty, merged: [], backup };
    for (const { path, name } of standards) checkStandard(cwd, task.path, path, name);
    const value = afterSync?.(result);
    check(!value?.then, '同步后授权检查须同步完成');
    verifyPending(localState(local, task).dirty);
    confirmMain(main, task, head);
    return result;
  }
  for (const f of updates) {
    check(!/(^|\/)\.gitignore$/i.test(f.name), '主线忽略规则已变化，请人工核对');
    manifest(task.path, [f.name]);
    f.path = join(task.path, f.name);
    f.before = stamp(f.path);
    check((f.type === 'A') === (f.before === 'deleted'), '任务文件与主线新增或删除冲突：' + f.name);
    for (const name of pending.keys()) {
      check(!overlap(key(f.name), key(name)) || f.name === name, '主线更新与任务目录冲突：' + name);
    }
  }
  const shared = updates.filter(f => pending.has(f.name));
  const merged = shared.map(f => f.name);
  const { backup, stage } = temporary(root, task);
  const index = join(local.dir, 'index'), lock = index + '.lock', old = join(stage, 'old.index');
  const applied = [], dirs = [];
  let backedUp, locked, indexed, moved, finished;
  const next = { ...task, head, base: head, refreshedFrom: task.head };
  const ref = 'refs/heads/' + task.name;
  try {
    savePending(backup, task, head, pending, merged);
    backedUp = true;
    const { tree, edits } = combine(local, task.head, head, shared, join(stage, 'pending.index'), resolvePaths);
    const expected = [...initial.dirty.filter(name => !merged.includes(name)), ...edits];
    const prepared = stageChanges(local, head, tree, updates, stage);
    checkCheckoutAccess(task.path, updates.filter(f => f.type !== 'A').map(f => f.name), { task: true });
    closeSync(openSync(lock, 'wx'));
    locked = stamp(lock);
    const beforeIndex = stamp(index);
    copyFileSync(index, old, constants.COPYFILE_EXCL);
    confirmMain(mainRepo(cwd), task, head);
    const before = localState(taskRepo(cwd, task), task);
    check(same(initial.dirty, before.dirty), drift);
    verifyPending(before.dirty);
    install(task, updates, applied, dirs);
    check(stamp(index) === beforeIndex && stamp(lock) === locked, drift);
    renameSync(prepared, index);
    indexed = stamp(index);
    local(['update-ref', '--no-deref', '-m', 'QuestBoard sync', ref, head, task.head]);
    moved = true;
    const verify = () => {
      const { dirty } = localState(taskRepo(cwd, next), next);
      check(same(dirty, expected), drift);
      for (const [name, prior] of pending) {
        if (!merged.includes(name)) check(stamp(join(task.path, name)) === prior, drift);
      }
      for (const f of applied) {
        check(stamp(f.path) === f.installed, drift);
        if (f.savedStamp) check(stamp(f.saved) === f.savedStamp, drift);
      }
      confirmMain(mainRepo(cwd), task, head);
      return dirty;
    };
    const result = { task: next, dirty: verify(), merged, backup };
    for (const { path, name } of standards) checkStandard(cwd, task.path, path, name);
    if (afterSync) {
      const value = afterSync(result);
      check(!value?.then, '同步后授权检查须同步完成');
      verify();
    }
    finished = true;
    return result;
  } catch (error) {
    const reason = error.safe || error.status ? error.message : '工作区同步失败，请检查路径、文件占用及磁盘空间';
    const failure = Object.assign(new Error(reason), { safe: true, status: 409 });
    if (backedUp) failure.backup = backup;
    if (error.syncConflict) failure.syncConflict = error.syncConflict;
    try {
      if (moved) local(['update-ref', '--no-deref', '-m', 'QuestBoard sync rollback', ref, task.head, head]);
      if (indexed) {
        check(stamp(index) === indexed, drift);
        renameSync(old, index);
      }
      if (applied.length || dirs.length) {
        const restoredStamps = restoreFiles(task, applied, dirs);
        const { dirty } = localState(taskRepo(cwd, task), task);
        check(same(dirty, initial.dirty), drift);
        const restored = dirty.map(name => {
          const current = stamp(join(task.path, name));
          check(current === (restoredStamps.get(name) ?? pending.get(name)), drift);
          return [name, current];
        });
        failure.restored = { head: task.head, pending: restored, backup };
      }
      finished = true;
    } catch {
      failure.message = '工作区同步未能安全回滚，已保留现场和备份，请人工核对：' + backup;
    }
    throw failure;
  } finally {
    // A cleanup warning must never mask the committed HEAD and new stamps.
    try { if (locked && stamp(lock) === locked) unlinkSync(lock); } catch { /* Leave a foreign or locked file intact. */ }
    try {
      if (finished && real(stage) && real(backup) && stage.startsWith(backup + sep)) {
        rmSync(stage, { recursive: true, force: true });
      }
    } catch { /* The scratch copy stays in the backup folder. */ }
  }
}
