import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { engineAsset, legacyChannel, sameChannel } from './engines.mjs';
import { key, overlap } from './paths.mjs';
export { key, overlap };
import { extname, isAbsolute, join, parse, resolve } from 'node:path';

const board = realpathSync.native(resolve(import.meta.dirname, '..'));
const windows = process.platform === 'win32';

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

export function workspace(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || /[\x00-\x1f]/.test(cwd) ||
      (windows && !/^[a-z]:[\\/]/i.test(cwd))) {
    invalid('请填写本机工程目录的绝对路径');
  }
  let root;
  try {
    root = realpathSync.native(cwd);
    if (!statSync(root).isDirectory()) root = null;
  } catch {
    invalid('工程目录不存在或无法访问');
  }
  if (!root || root === parse(root).root || (windows && !/^[a-z]:\\/i.test(root))) {
    invalid('请选择本机工程文件夹，不能使用磁盘根目录');
  }
  if (overlap(key(root), key(board)) || overlap(key(resolve(cwd)), key(board))) {
    invalid('工程目录不能与 QuestBoard 目录重叠');
  }
  if (/(^|[\\/])\.qb-[0-9a-f]{16}(?:[\\/]|$)/i.test(root)) invalid('不能把任务工作区或验证目录绑定为正式工程或缓存');
  return root;
}

const device = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;

// Revalidate on dispatch. A queued directory may have been replaced with a junction.
export function scopes(cwd, paths) {
  if (!Array.isArray(paths) || paths.length > 32) invalid('资源范围应为最多 32 项的相对路径列表');
  const result = new Set();
  for (const path of paths) {
    if (typeof path !== 'string' || !path || path.length > 1024 || /^[\\/]/.test(path) ||
        /[\x00-\x1f<>:"|?*\[\]]/.test(path)) {
      invalid('资源范围仅支持工程内的相对路径，不能包含通配符');
    }
    const parts = path.split(/[\\/]+/).filter(part => part && part !== '.');
    if (!parts.length || parts.some(part =>
      part.length > 255 || /[ .]$/.test(part) || device.test(part))) {
      invalid('资源路径不能包含上级目录、保留名称或无效文件名');
    }
    let current = cwd;
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      let info, canonical;
      try {
        info = lstatSync(current, { throwIfNoEntry: false });
        if (!info) break; // New files and directories can be reserved before creation.
        if (!info.isSymbolicLink()) canonical = realpathSync.native(current);
      } catch {
        invalid('资源路径无法访问，请检查工程目录');
      }
      if (!canonical || key(canonical) !== key(current) || (info.isFile() && info.nlink > 1)) {
        invalid('资源范围不能经过链接、联接或路径别名');
      }
      if (!info.isDirectory() && (i < parts.length - 1 || !info.isFile())) {
        invalid('资源范围中包含无效的文件或目录');
      }
    }
    result.add(parts.join('/'));
  }
  return [...result];
}

export function readOnly({ dynamic, exclusive, paths }) {
  return !!dynamic && !exclusive && !paths?.length;
}

// Only the operator's project settings can extend a write grant outside the checkout.
export function channelRoots(cwd, text) {
  if (typeof text !== 'string' || text.length > 8192) invalid('附加目录格式无效');
  const roots = new Set();
  const protectedPaths = [homedir(), process.env.LOCALAPPDATA, process.env.APPDATA,
    process.env.SystemRoot, process.env.ProgramFiles, process.env.ProgramData].filter(Boolean);
  for (const line of text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
    const path = workspace(line);
    if (key(resolve(line)) !== key(path) || overlap(key(cwd), key(path)) ||
        /(^|[\\/])\.(git|codex|ssh|agents)([\\/]|$)/i.test(path) ||
        protectedPaths.some(parent => key(parent) === key(path) || key(parent).startsWith(key(path) + '/'))) {
      invalid('请仅填写工程外独立的工具缓存目录，不得使用链接、用户根目录或工程目录');
    }
    roots.add(path);
  }
  if (roots.size > 12) invalid('最多配置 12 个附加目录');
  return [...roots];
}

function locks(scope, checkout = true) {
  if (readOnly(scope)) return [];
  const held = [];
  if (checkout) {
    const root = key(scope.cwd);
    if (scope.paths?.length) held.push(...scope.paths.map(path => root + '/' + key(path)));
    else held.push(root);
  }
  if (scope.ue && scope.channelRoots) held.push(...scope.channelRoots.split('\n').map(key));
  return held;
}

// Only isolated UE editors can share the pool. Other engines, manual claims,
// whole-project grants and old jobs without an assigned port retain exclusivity.
export const isolatedUE = job => !!job.isolated && job.engineProfile === 'unreal';
function separateEditors(a, b) {
  if (![a, b].every(j => isolatedUE(j) && !j.exclusive && !j.legacyBuild &&
    (!['running', 'stopping', 'held'].includes(j.status) || j.request || j.mcpPort))) return false;
  if (a.id && a.id === b.id) return false;
  if (a.project !== b.project && overlap(key(a.cwd), key(b.cwd))) return false;
  // UBT owns these three build caches under its single-instance mutex.
  // Arbitrary shared paths must still exclude concurrent writers.
  const roots = j => (j.channelRoots || '').split('\n').filter(Boolean).map(key);
  const buildCache = /\/(?:UNREALBUILDTOOL|UNREALENGINE\/INTERMEDIATE\/BUILD|ENGINE\/SAVED\/UNREALBUILDTOOL\/CACHE)$/;
  const left = roots(a), right = roots(b);
  return !left.some(p => overlap(p, key(b.cwd)) || right.some(q =>
    overlap(p, q) && !(p === q && buildCache.test(p)))) && !right.some(p => overlap(p, key(a.cwd)));
}

// A directory can produce a new asset before its exact name is known.
// Scope that reservation to the phase. Named code files remain mergeable.
function directory(job, path) {
  if (!extname(path)) return true;
  try { return lstatSync(join(job.cwd, path), { throwIfNoEntry: false })?.isDirectory(); }
  catch { return true; }
}

// An isolated checkout is private, but its editor's extra roots are still shared.
export function sharedWrites(job) {
  return locks(job, !job.isolated || !!job.exclusive);
}

export function chatConflict(job, folders) {
  return folders.length > 0 && sharedWrites(job).some(path => folders.some(cwd => overlap(path, key(cwd))));
}

// Validation owns the main checkout and the editor's extra directories,
// including against shared jobs that do not request an editor themselves.
export function channelConflict(job, lane) {
  return (job.ue && sameChannel(job, lane)) ||
    chatConflict(job, [lane.cwd, ...(lane.channelRoots ? lane.channelRoots.split('\n') : [])]);
}

export function conflict(a, b) {
  if (a.ue && b.ue && sameChannel(a, b)) {
    if (!separateEditors(a, b)) return legacyChannel(a) ? 'UE 执行通道已占用' : '编辑器通道已占用';
    // Separate UE projects have already checked checkout and cache overlap.
    if (a.project !== b.project) return '';
  }
  if (!a.cwd || !b.cwd) return a.project === b.project ? '同一工程已被占用' : '';
  // Isolated text edits have separate files and build inputs. An explicit
  // whole-project grant or a manual claimant still excludes other writers.
  if (a.isolated && b.isolated && a.project === b.project && !a.exclusive && !b.exclusive) {
    const shared = (a.paths ?? []).some(left => (b.paths ?? []).some(right =>
      overlap(key(left), key(right)) && (asset(left) || asset(right) ||
        (directory(a, left) && directory(b, right)))));
    return shared ? '二进制资产已占用' : '';
  }
  const right = locks(b);
  return locks(a).some(left => right.some(path => overlap(left, path))) ? '工程资源范围重叠' : '';
}

export const asset = path => engineAsset(path) || /\.(blend|fbx|glb|psd|exr|tga|png|jpe?g|tiff?|webp|dds|hdr|bmp|gif|ico|ttf|otf|wav|ogg|flac|mp[34]|mov|webm|zip|7z|pak|dll|lib|exe|bin)$/i.test(path);
