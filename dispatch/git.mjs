import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { key as pathKey, scopes } from './resources.mjs';

export const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const key = path => path.toUpperCase();
export const records = text => text.split('\0').filter(Boolean);
const stateFiles = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
  'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG'];

// Report stable diagnostics, never raw stderr (paths, URLs, credentials or file contents).
export function gitFailure(command, result, timeout) {
  const code = result.error?.code || result.signal || 'exit ' + result.status;
  const detail = String(result.stderr ?? '').slice(-8192);
  const rules = [
    [code === 'ETIMEDOUT', '执行超时（' + timeout / 1000 + ' 秒）', 'retry'],
    [code === 'ENOBUFS', '输出超过 32 MiB 上限，请检查未跟踪文件和忽略规则'],
    [code === 'ENOENT', '找不到 Git 程序或工作目录'],
    [/no space left|disk full/i.test(detail), '磁盘空间不足'],
    [/index file corrupt|bad object|corrupt|not a git repository/i.test(detail), '仓库、索引或 Git 对象异常'],
    [/dubious ownership/i.test(detail), '仓库所有权与运行账户不一致'],
    [/identity unknown|auto-detect email/i.test(detail), '请检查 Git 用户名与邮箱'],
    [/\.lock['": ]+.*(?:file exists|already exists)|another git process|sharing violation|resource busy|used by another process|temporarily unavailable/i.test(detail)
      || ['EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE'].includes(code), '仓库或文件暂时被占用', 'retry'],
    [/permission denied|access is denied/i.test(detail) || ['EACCES', 'EPERM'].includes(code), '文件访问被拒绝，请检查权限或占用'],
    [/filename too long/i.test(detail), '文件路径过长'],
    [true, '请检查仓库状态与文件权限'],
  ];
  const [, message, recovery] = rules.find(([match]) => match);
  return Object.assign(new Error('Git ' + command + ' 失败（' + code + '）：' + message),
    { safe: true, status: 409, recovery });
}

export function refuse(message, recovery) {
  throw Object.assign(new Error(message), { safe: true, status: 409, recovery });
}

// Git runs in the trusted host. Do not inherit alternate repositories or execute
// project-selected hooks, filters, filesystem monitors, or external diff commands.
function gitDirectory(cwd, origin) {
  const file = join(cwd, '.git');
  // Only a host-created worktree of this exact configured repository can
  // opt into linked-index operations. Shared mode still rejects .git files.
  if (!origin) return file;
  const dot = lstatSync(file);
  if (!dot.isFile() || dot.nlink !== 1 || dot.size > 8192) refuse('任务工作区的 Git 指针无效');
  const match = /^gitdir: (.+)$/.exec(readFileSync(file, 'utf8').trimEnd());
  if (!match) refuse('任务工作区的 Git 指针无效');
  const dir = resolve(cwd, match[1]);
  const common = join(origin, '.git');
  const same = (a, b) => pathKey(a) === pathKey(b);
  if (!same(dirname(dir), join(common, 'worktrees')) || !basename(dir) ||
      !same(realpathSync.native(dir), dir) || !same(realpathSync.native(cwd), cwd) ||
      !same(resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trimEnd()), common) ||
      !same(resolve(dir, readFileSync(join(dir, 'gitdir'), 'utf8').trimEnd()), file)) {
    refuse('工作区与正式仓库的绑定已改变');
  }
  return dir;
}

export function repository(cwd, origin) {
  const dir = gitDirectory(cwd, origin);
  if (!isAbsolute(cwd) || !lstatSync(dir).isDirectory() || !lstatSync(join(dir, 'index')).isFile()) {
    refuse('自动提交需要工程根目录下的普通 Git 仓库');
  }
  if (stateFiles.some(name => existsSync(join(dir, name)))) refuse('Git 操作尚未结束，请先检查仓库');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name)));
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  const flags = ['-C', cwd, '--no-optional-locks', '--no-replace-objects',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false',
    '-c', 'protocol.allow=never', '-c', 'submodule.recurse=false', '-c', 'gc.auto=0'];
  function git(args, input, index, allowOne = false, timeout = 60000) {
    const literal = args[0] === 'check-ignore' ? [] : ['--literal-pathspecs'];
    const r = spawnSync('git', [...flags, ...literal, ...args], {
      cwd: import.meta.dirname, env: index ? { ...env, GIT_INDEX_FILE: index } : env,
      encoding: 'utf8', windowsHide: true, input, timeout, maxBuffer: 32 * 1024 * 1024,
    });
    if (r.error || (r.status !== 0 && !(allowOne && r.status === 1))) {
      throw gitFailure(args[0], r, timeout);
    }
    git.lastStatus = r.status;
    return r.stdout;
  }
  if (relative(cwd, git(['rev-parse', '--show-toplevel']).trimEnd())) {
    refuse('Git 实际工作区与已授权工程不一致');
  }
  const filters = git(['config', '-z', '--name-only', '--get-regexp',
    '^filter\\..*\\.(clean|smudge|process|required)$'], undefined, undefined, true);
  for (const name of new Set(records(filters))) {
    if (!/^filter\.[\w.-]+\.(clean|smudge|process|required)$/.test(name)) refuse('Git 过滤器配置异常');
    flags.push('-c', name + (name.endsWith('.required') ? '=false' : '='));
  }
  git.dir = dir;
  return git;
}

export function status(git, { detached = false, light = false } = {}) {
  const rows = records(git(['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
    '--no-renames', '--ignore-submodules=all', '--untracked-files=all', ...(light ? [] : ['--ignored=matching'])]));
  const head = rows.find(r => r.startsWith('# branch.oid '))?.slice(13);
  const branch = rows.find(r => r.startsWith('# branch.head '))?.slice(14);
  if (!hash.test(head) || !branch || (!detached && branch === '(detached)')) refuse('需要已提交且处于本地分支的 Git 工程');
  const dirty = [], staged = [], ignored = [], changes = [];
  // Ordinary status omits assume-unchanged and skip-worktree entries.
  for (const entry of records(git(['ls-files', '-v', '-z']))) {
    if (entry[0] !== 'H') ignored.push(entry.slice(2));
  }
  for (const row of rows) {
    if (row.startsWith('# ')) continue;
    if (row.startsWith('! ')) ignored.push(row.slice(2));
    else if (row.startsWith('? ')) {
      dirty.push(row.slice(2));
      changes.push({ path: row.slice(2), flag: '??' });
    }
    else if (row.startsWith('1 ')) {
      const path = row.split(' ').slice(8).join(' ');
      dirty.push(path);
      changes.push({ path, flag: row.slice(2, 4) });
      if (row[2] !== '.' || row[3] === 'A') staged.push(path);
    } else refuse('存在未解决的 Git 冲突或未知文件状态');
  }
  return { head, branch, dirty, staged, ignored, changes };
}

// Capture the starting state while the scheduler holds the write grant.
export function beginGit(cwd, origin) {
  if (!existsSync(join(cwd, '.git'))) return null;
  try {
    const { head, branch, dirty, ignored } = status(repository(cwd, origin));
    return { head, branch, dirty, ignored };
  } catch (error) {
    if (error.safe) throw error;
    refuse('无法读取 Git 基线，请检查工程和仓库权限');
  }
}

export function manifest(cwd, files) {
  if (!Array.isArray(files) || !files.length || files.length > 256) refuse('提交需列出 1 至 256 个具体文件');
  const paths = files.map(file => {
    const [path] = scopes(cwd, [file]);
    if (file.replaceAll('\\', '/') !== path ||
        /(^|\/)(?:\.git(?:modules|attributes|config|hooks)?|\.codex|\.agents|\.questboard)(\/|$)/i.test(path)) {
      refuse('提交路径不规范或涉及受保护的元数据');
    }
    const stat = lstatSync(join(cwd, path), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) refuse('自动提交只允许具体文件');
    return path;
  });
  if (new Set(paths.map(key)).size !== paths.length) refuse('提交文件重复');
  return paths;
}

function overlaps(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

// A later grant can introduce a new file or widen a directory. It must never
// reset the history of files already covered, even across a release or retry.
function checkHistory(git, baseline, head, paths) {
  const grants = baseline.grants ?? [];
  let previous = baseline.head;
  for (const next of [...grants.map(g => g.head), head]) {
    if (!hash.test(next)) refuse('写入授权缺少有效的 Git 版本');
    if (previous !== next) git(['merge-base', '--is-ancestor', previous, next]);
    previous = next;
  }
  const groups = new Map();
  for (const path of paths) {
    const file = key(path);
    const first = grants.find(g => !g.paths.length || g.paths.some(scope => overlaps(key(scope), file)));
    const since = first?.head ?? baseline.head;
    if (since === head) continue;
    if (!groups.has(since)) groups.set(since, []);
    groups.get(since).push({ file, path });
  }
  for (const [since, files] of groups) {
    // Inspect every intervening commit, including changes later reverted.
    const changed = records(git(['log', '--no-renames', '--no-textconv', '--format=', '-z', '--name-only', '-m', since + '..' + head]));
    for (const name of changed) {
      const other = key(name);
      const match = files.find(({ file }) => overlaps(file, other));
      if (match) refuse('授权后已有其他提交修改同一文件（' + match.path + '）');
    }
  }
}

// The controller checks path ownership and keeps the grant until this returns.
// Prepare the tree from HEAD alone. Mirror only the selected entries into a
// locked copy of the real index, preserving all unrelated staged content.
export function commitGit(cwd, baseline, files, message, { origin, confirm, freeze } = {}) {
  const git = repository(cwd, origin);
  const index = join(git.dir, 'index'), lock = index + '.lock';
  const scratch = index + '.qb-' + randomUUID();
  let locked = false, published;
  try {
    if (!hash.test(baseline?.head) || !Array.isArray(baseline?.dirty)) refuse('缺少有效的授权前 Git 基线');
    if (typeof message !== 'string' || !message.trim() || message.length > 4096 || message.includes('\0')) {
      refuse('Git 提交说明无效');
    }
    const paths = manifest(cwd, files);
    const input = paths.join('\0') + '\0';
    const selected = paths.map(key);
    // File/directory replacements could otherwise erase a staged child of the requested path.
    const touchesSelection = name => {
      const p = key(name).replace(/\/$/, '');
      return selected.some(k => overlaps(k, p));
    };
    const fd = openSync(lock, 'wx');
    locked = true;
    closeSync(fd);
    copyFileSync(index, lock);
    const { head, branch, staged, ignored } = status(git);
    if (branch !== baseline.branch) refuse('当前分支与授权时不同');
    if (baseline.dirty.some(touchesSelection)) refuse('提交文件在授权前已有未提交改动');
    if (staged.some(touchesSelection)) refuse('提交文件已被其他操作暂存');
    if (ignored.some(touchesSelection) || baseline.ignored?.some(touchesSelection)) refuse('提交清单包含忽略文件');
    checkHistory(git, baseline, head, paths);
    if (git(['check-ignore', '--no-index', '-z', '--stdin'], input, undefined, true)) refuse('提交清单包含忽略文件');
    const attrs = records(git(['check-attr', '-z', '--stdin', 'filter'], input));
    if (attrs.some((a, i) => i % 3 === 2 && a !== 'unspecified' && a !== 'unset')) refuse('外部过滤器文件需人工提交');

    git(['read-tree', head], undefined, scratch);
    const list = ['--pathspec-from-file=-', '--pathspec-file-nul'];
    git(['add', '-A', ...list], input, scratch);
    const changes = records(git(['diff', '--cached', '--raw', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', head], undefined, scratch));
    const remaining = new Set(paths);
    for (let i = 0; i < changes.length; i += 2) {
      if (!/^:(000000|100644|100755) (000000|100644|100755) /.test(changes[i]) ||
          !remaining.delete(changes[i + 1])) refuse('提交范围不一致或包含链接、子模块');
    }
    if (remaining.size) refuse('提交清单含未发生变更的文件');
    confirm?.(head);
    const tree = git(['write-tree'], undefined, scratch).trim();
    const id = git(['commit-tree', tree, '-p', head, '-F', '-'], message.trim() + '\n').trim();
    if (!hash.test(id)) refuse('无法确认 Git 提交号');
    git(['reset', '-q', id, ...list], input, lock);
    // One ref update records the host's per-turn receipt alongside the new HEAD.
    const note = freeze ? ['--create-reflog', '-m', 'QuestBoard freeze ' + freeze] : ['-m', 'QuestBoard commit'];
    git(['update-ref', ...note, 'HEAD', id, head]);
    published = id;
    renameSync(lock, index);
    return id;
  } catch (error) {
    if (published) refuse(`已提交 ${published}，索引更新失败，已保留 index.lock，请人工核对`);
    if (error.safe) throw error;
    if (error.status === 400) refuse(error.message);
    refuse('Git 索引繁忙或文件不可访问，请检查后再试');
  } finally {
    if (locked && !published) rmSync(lock, { force: true });
    if (locked) rmSync(scratch, { force: true });
  }
}
