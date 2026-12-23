import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { checkCheckoutAccess } from './checkout-access.mjs';
import { hash, records, refuse, status } from './git.mjs';
import { legacyChannel } from './engines.mjs';
import { key, scopes } from './resources.mjs';
import { area, mainRepo, taskRepo } from './worktrees.mjs';

const check = (valid, reason) => { if (!valid) refuse(reason); };
const changed = '缓存路径、类型或内容已改变';
const inspect = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const real = path => !relative(path, realpathSync.native(path));

export function checkout({ cwd, space, task, state, tip, merged }) {
  const main = mainRepo(cwd);
  const id = task.name.split('/').at(-1);
  const root = area(cwd, space);
  check(/^[1-9]\d*$/.test(id) && task.name === 'questboard/' + space + '/' + id &&
    task.path === join(root, 'job-' + id) && inspect(root)?.isDirectory() && real(root) &&
    inspect(task.path)?.isDirectory() && real(task.path), '任务工作区标识或路径不符');
  check(hash.test(tip) && (state === 'merged' ? hash.test(merged) : state === 'empty' && tip === task.head),
    '缺少已合入或无改动的交付记录');
  const git = taskRepo(cwd, { ...task, head: tip });
  const ancestor = (from, to) => {
    main(['merge-base', '--is-ancestor', from, to], undefined, undefined, true);
    check(main.lastStatus === 0, '目标分支已不再包含该交付');
  };
  if (state === 'merged') ancestor(tip, merged);
  const ensureClean = () => {
    check(!existsSync(join(git.dir, 'locked')), '工作区或 Git 索引已锁定');
    if (existsSync(join(git.dir, 'index.lock'))) refuse('Git 索引暂时被占用', 'retry');
    const snapshot = status(git, { light: true });
    check(snapshot.head === tip && snapshot.branch === task.name && !snapshot.dirty.length &&
      !snapshot.ignored.length, '工作区有本地修改或分支已变化');
    // The target branch can move while Windows checks a large batch of files.
    ancestor(merged || tip, 'refs/heads/' + task.targetBranch);
  };
  ensureClean();
  return { git, ensureClean };
}

// Restrict cleanup to a tracked UE project and source plugins. A packaged
// plugin may need its Intermediate directory even when it is Git-ignored.
export function rootsOf(tracked) {
  const projects = tracked.filter(p => /^[^/]+\.uproject$/i.test(p));
  if (!projects.length) return [];
  const rules = new Set(projects.map(p => key('Build/BuildRules/' + p.replace(/\.uproject$/i, 'ModuleRules.pdb'))));
  const roots = new Map([['Intermediate', rules], ['Saved/QA/DDC'], ['DerivedDataCache']]);
  // Only an editor module declared by this project's (or plugin's) tracked
  // build rules can opt its matching DLL's symbols into cleanup.
  const addSymbols = prefix => {
    const symbols = new Set();
    for (const path of tracked) {
      if (!path.startsWith(prefix + 'Source/') || /\/ThirdParty\//i.test(path)) continue;
      const module = /\/([\p{L}\p{N}_]+)\.Build\.cs$/iu.exec(path)?.[1];
      if (module) symbols.add(key('UnrealEditor-' + module + '.pdb'));
    }
    if (symbols.size) roots.set(prefix + 'Binaries/Win64', symbols);
  };
  addSymbols('');
  for (const path of tracked) {
    const plugin = /^(Plugins\/[^/]+)\/[^/]+\.uplugin$/i.exec(path)?.[1];
    if (plugin && tracked.some(p => p.startsWith(plugin + '/Source/') && /\.cpp$/i.test(p))) {
      roots.set(plugin + '/Intermediate');
      addSymbols(plugin + '/');
    }
  }
  const names = tracked.map(key);
  return [...roots].filter(([root]) => !names.some(p => p === key(root) || p.startsWith(key(root) + '/')));
}

// Deliberately leave unfamiliar outputs in place. In particular an .obj
// may be a 3D model, so require a C/C++ source suffix for compiler objects.
export function generated(root, path) {
  if (!root.endsWith('Intermediate')) {
    return /\.udd$/i.test(path) || /^TestData\/\d+\/TestData_\d+kb\.dat$/i.test(path);
  }
  if (/^CachedAssetRegistryDiscovery\.bin$|^CachedAssetRegistry\/CachedAssetRegistry[\w.-]*\.(bin|ref)$/i.test(path)) return true;
  if (!path.startsWith('Build/')) return false;
  return /\.(pch|gch|uhtmanifest|uhtpath|uhtsettings|uhttimestamps)$/i.test(path) ||
    /\.(?:c|cc|cpp|cxx|ixx|h|hpp)\.(?:obj|o|sarif|dep\.json)(?:\.rsp)?$/i.test(path) ||
    /^(?:ActionHistory|DependencyCache|FileHashCache|SourceFileCache|XmlConfigCache|Makefile)\.bin$/i.test(basename(path));
}

function scan(root, folder, files, dirs, symbols) {
  check(scopes(root, [folder])[0] === folder, changed);
  const base = join(root, folder);
  if (!inspect(base)) return;
  const binaries = folder.endsWith('Binaries/Win64');
  for (let parent = dirname(base); parent !== root; parent = dirname(parent)) {
    check(!inspect(join(parent, '.git')), '缓存位于另一份仓库内');
  }
  const visit = (path, prefix) => {
    const stat = inspect(path);
    check(stat?.isDirectory() && real(path) && stat.dev === device, changed);
    const before = files.length;
    for (const name of readdirSync(path)) {
      check(!/[\x00-\x1f\\/:]|[. ]$/.test(name), changed);
      const child = join(path, name);
      const entry = inspect(child);
      check(entry && !entry.isSymbolicLink() && entry.dev === device, '缓存含链接或异常路径');
      check(name.toLowerCase() !== '.git', '缓存目录内存在另一份仓库');
      if (name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (!binaries) visit(child, prefix + name + '/');
      } else {
        check(entry.isFile() && entry.nlink === 1n, '缓存含硬链接或特殊文件');
        const file = prefix + name;
        let binary;
        if (symbols?.has(key(file))) {
          const dll = child.slice(0, -4) + '.dll';
          const stat = inspect(dll);
          if (!stat?.isFile()) continue;
          binary = { path: dll, stat };
        } else if (binaries || !generated(folder, file)) continue;
        check(files.length < 50000, '缓存文件过多，请人工核对');
        files.push({ path: child, name: folder + '/' + file, stat: entry, binary });
      }
    }
    if (!binaries && files.length > before) dirs.push({ path, stat });
  };
  const device = inspect(root).dev;
  visit(base, '');
}

function verify({ path, stat }) {
  const current = inspect(path);
  check(current && current.dev === stat.dev && current.ino === stat.ino && real(path) &&
    (stat.isDirectory() ? current.isDirectory() : current.isFile() && current.nlink === 1n &&
      current.size === stat.size && current.mtimeNs === stat.mtimeNs && current.ctimeNs === stat.ctimeNs), changed);
}

export async function cleanTaskCache(version, confirm) {
  const result = { state: 'done', files: 0, bytes: 0 };
  if (!legacyChannel(version)) return result;
  try {
    const { git, ensureClean } = checkout(version);
    const root = version.task.path;
    const files = [], dirs = [];
    for (const [folder, symbols] of rootsOf(records(git(['ls-files', '-z'])))) {
      scan(root, folder, files, dirs, symbols);
    }
    if (!files.length) return result;
    const names = files.map(f => f.name);
    const ignored = git(['check-ignore', '-z', '--stdin'], names.join('\0') + '\0', undefined, true);
    check(ignored === names.join('\0') + '\0', '存在未被 Git 忽略的缓存文件');
    checkCheckoutAccess(root, names, { exclusive: true, retries: version.cacheRetries });
    ensureClean();
    if (!await confirm()) return null;
    // Never recursively delete a directory. A file added during the scan
    // stays in place, as does every file not explicitly matched above.
    for (const file of files) {
      if (file.binary) verify(file.binary);
      verify(file);
      unlinkSync(file.path);
      result.files++;
      if (file.binary) result.pdbFiles = (result.pdbFiles ?? 0) + 1;
      result.bytes += Number(file.stat.size);
    }
    for (const dir of dirs) {
      verify(dir);
      try { rmdirSync(dir.path); }
      catch (e) { if (!['ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
    }
  } catch (e) {
    result.state = result.files ? 'partial' : 'skipped';
    if (e.safe || e.status) result.reason = e.message;
    else if (e.code && /^[A-Z0-9_]+$/.test(e.code)) {
      // Report only a path relative to this workspace. Never include raw OS errors.
      const path = e.path && version.task?.path ? relative(version.task.path, e.path) : '';
      const name = path && !path.startsWith('..') && !isAbsolute(path) ? '：' + path.slice(0, 360) : '';
      result.reason = '缓存文件操作失败（' + e.code + '）' + name;
    } else result.reason = '缓存路径或占用状态无法确认';
    if (e.recovery === 'retry' || ['EBUSY', 'EAGAIN', 'ETIMEDOUT', 'EMFILE', 'ENFILE'].includes(e.code))
      result.retryable = true;
  }
  return result;
}
