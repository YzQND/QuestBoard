import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { checkCheckoutAccess } from './checkout-access.mjs';
import { hash, records, refuse, status } from './git.mjs';
import { legacyChannel } from './engines.mjs';
import { key, scopes } from './resources.mjs';
import { area, mainRepo, taskRepo } from './worktrees.mjs';

const check = (valid, reason) => { if (!valid) refuse(reason); };
const changed = '缓存路径、类型或内容已改变';
const inspect = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const real = path => !relative(path, realpathSync.native(path));

function checkout({ cwd, space, task, state, tip, merged }) {
  const main = mainRepo(cwd);
  const id = task.name.split('/').at(-1);
  const root = area(cwd, space);
  check(/^[1-9]\d*$/.test(id) && task.name === 'questboard/' + space + '/' + id &&
    task.path === join(root, 'job-' + id) && inspect(root)?.isDirectory() && real(root) &&
    inspect(task.path)?.isDirectory() && real(task.path), '任务工作区标识或路径不符');
  check(hash.test(tip) && (state === 'merged' ? hash.test(merged) : state === 'empty' && tip === task.head),
    '缺少已合入或无改动的交付记录');
  const git = taskRepo(cwd, { ...task, head: tip });
  const ensureClean = () => {
    check(!existsSync(join(git.dir, 'index.lock')) && !existsSync(join(git.dir, 'locked')),
      '工作区或 Git 索引已锁定');
    const snapshot = status(git, { light: true });
    check(snapshot.head === tip && snapshot.branch === task.name && !snapshot.dirty.length &&
      !snapshot.ignored.length, '工作区有本地修改或分支已变化');
  };
  ensureClean();
  const ancestor = (from, to) => {
    main(['merge-base', '--is-ancestor', from, to], undefined, undefined, true);
    check(main.lastStatus === 0, '目标分支已不再包含该交付');
  };
  if (state === 'merged') ancestor(tip, merged);
  ancestor(merged || tip, 'refs/heads/' + task.targetBranch);
  return { git, ensureClean };
}

// Restrict cleanup to a tracked UE project and source plugins. A packaged
// plugin may need its Intermediate directory even when it is Git-ignored.
function rootsOf(tracked) {
  if (!tracked.some(p => /^[^/]+\.uproject$/i.test(p))) return [];
  const roots = ['Intermediate', 'Saved/QA/DDC', 'DerivedDataCache'];
  for (const path of tracked) {
    const plugin = /^(Plugins\/[^/]+)\/[^/]+\.uplugin$/i.exec(path)?.[1];
    if (plugin && tracked.some(p => p.startsWith(plugin + '/Source/') && /\.cpp$/i.test(p))) {
      roots.push(plugin + '/Intermediate');
    }
  }
  const names = tracked.map(key);
  return [...new Set(roots)].filter(root => !names.some(p => p === key(root) || p.startsWith(key(root) + '/')));
}

// Deliberately leave unfamiliar outputs in place. In particular an .obj
// may be a 3D model, so require a C/C++ source suffix for compiler objects.
function generated(root, path) {
  if (!root.endsWith('Intermediate')) {
    return /\.udd$/i.test(path) || /^TestData\/\d+\/TestData_\d+kb\.dat$/i.test(path);
  }
  if (/^CachedAssetRegistryDiscovery\.bin$|^CachedAssetRegistry\/CachedAssetRegistry[\w.-]*\.(bin|ref)$/i.test(path)) return true;
  if (!path.startsWith('Build/')) return false;
  return /\.(pch|gch|uhtmanifest|uhtpath|uhtsettings|uhttimestamps)$/i.test(path) ||
    /\.(?:c|cc|cpp|cxx|ixx|h|hpp)\.(?:obj|o|sarif|dep\.json)(?:\.rsp)?$/i.test(path) ||
    /^(?:ActionHistory|DependencyCache|FileHashCache|SourceFileCache|XmlConfigCache|Makefile)\.bin$/i.test(basename(path));
}

function scan(root, folder, files, dirs) {
  check(scopes(root, [folder])[0] === folder, changed);
  const base = join(root, folder);
  if (!inspect(base)) return;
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
      if (entry.isDirectory()) visit(child, prefix + name + '/');
      else {
        check(entry.isFile() && entry.nlink === 1n, '缓存含硬链接或特殊文件');
        const file = prefix + name;
        if (!generated(folder, file)) continue;
        check(files.length < 50000, '缓存文件过多，请人工核对');
        files.push({ path: child, name: folder + '/' + file, stat: entry });
      }
    }
    if (files.length > before) dirs.push({ path, stat });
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
    for (const folder of rootsOf(records(git(['ls-files', '-z'])))) scan(root, folder, files, dirs);
    if (!files.length) return result;
    const names = files.map(f => f.name);
    const ignored = git(['check-ignore', '-z', '--stdin'], names.join('\0') + '\0', undefined, true);
    check(ignored === names.join('\0') + '\0', '存在未被 Git 忽略的缓存文件');
    try { checkCheckoutAccess(root, names, { exclusive: true }); }
    catch { refuse('缓存文件被占用、只读或无法确认权限'); }
    ensureClean();
    if (!await confirm()) return null;
    // Never recursively delete a directory. A file added during the scan
    // stays in place, as does every file not explicitly matched above.
    for (const file of files) {
      verify(file);
      unlinkSync(file.path);
      result.files++;
      result.bytes += Number(file.stat.size);
    }
    for (const dir of dirs) {
      verify(dir);
      try { rmdirSync(dir.path); }
      catch (e) { if (!['ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
    }
  } catch (e) {
    result.state = result.files ? 'partial' : 'skipped';
    result.reason = e.safe || e.status ? e.message : '缓存路径或占用状态无法确认';
  }
  return result;
}
