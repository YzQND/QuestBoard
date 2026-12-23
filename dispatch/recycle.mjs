import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { checkout, generated, rootsOf } from './cache.mjs';
import { checkCheckoutAccess } from './checkout-access.mjs';
import { legacyChannel } from './engines.mjs';
import { records, refuse } from './git.mjs';
import { key } from './resources.mjs';
import { area, mainRepo, retireTask } from './worktrees.mjs';

const check = (ok, message) => { if (!ok) refuse(message); };
const inspect = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const real = path => !relative(path, realpathSync.native(path));
const changed = '回收期间文件、路径或类型已变化，已停止';
const file = stat => stat?.isFile() && stat.nlink === 1n;

// Only in a tracked Unreal project. Never preserve editor session credentials
// in an evidence archive. The agent's conversation lives outside this tree.
function unrealOutput(name) {
  if (/^Saved\/MCP\/(?:capability-token|diagnostics\/current-session\.json(?:\.tmp)?)$/.test(name) ||
      /^Saved\/D3DDriverByteCodeBlob_[\w-]+\.ushaderprecache$/.test(name) ||
      /^Saved\/UBA\/(?:\.isNot(?:AWS|GCP)|cas\/casdb|memgroups)$/.test(name) ||
      /^Saved\/Temp\/UE\/[^/]+Build\.bat\.lock$/.test(name)) return 'cache';
  if (/^Saved\/(?:CollisionSlice\/events\.jsonl|SourceControl\/UncontrolledChangelists\.json|UnrealBuildTool\/BuildConfiguration\.xml|Temp\/UE\/UECrashContext-\d+\.xml)$/.test(name) ||
      /^Saved\/ShaderDebugInfo\/.+\/(?:[^/]+\.(?:usf|ush|bat|in|txt)|DebugHash_[\da-f]{64})$/i.test(name) ||
      /^Saved\/QA\/.+\/tmp\/extensions\/\.cache\/compat\.dat$/.test(name)) return 'archive';
}

// An ignore rule alone never authorizes deletion. Copy evidence and original
// inputs verbatim, including matched source module DLLs and symbols.
export function recyclePolicy(version, tracked) {
  const roots = legacyChannel(version) ? rootsOf(tracked) : [];
  return name => {
    const engineFile = roots.length && unrealOutput(name);
    if (engineFile) return engineFile;
    if (/(^|\/)\./.test(name)) return;
    if (/^Saved\/(?:QA|Screenshots|VideoCaptures|Logs|Automation|Profiling|Config|Autosaves|Backup|Crashes)\//i.test(name)) {
      if (/\.(?:png|jpe?g|bmp|webp|gif|tiff?|exr|hdr|tga|psd|svg|dds|mp4|mkv|mov|avi|webm|wav|ogg|mp3)$/i.test(name) ||
          /\.(?:fbx|gltf|glb|blend\d*|obj|mtl|usd[acz]?|abc|uasset|umap|ubulk|uexp|np[yz]|faces\.bin|verts\.bin)$/i.test(name) ||
          /\.(?:py|ps1|bat|cmd|[mc]?js|lua|asm|dxil|hlsl|patch|folder|csv|tsv|jsonl?|xml|html?|md|txt|log|ini|pdf|dmp|utrace|zip|7z)$/i.test(name) ||
          /^Saved\/QA\/run\.lock$/i.test(name)) return 'archive';
    }
    for (const [root, symbols] of roots) {
      if (!name.startsWith(root + '/')) continue;
      const local = name.slice(root.length + 1);
      if (symbols?.has(key(local.replace(/\.dll$/i, '.pdb')))) return 'archive';
      if (root.endsWith('Binaries/Win64')) {
        if (/^(?:UnrealEditor\.modules|[\p{L}\p{N}_]+Editor\.target)$/iu.test(local)) return 'archive';
        continue;
      }
      if (generated(root, local)) return 'cache';
      if (root === 'DerivedDataCache' && /^VT\/TEXTURE_[A-F0-9]{32}_VTCHUNK[A-F0-9]{40}$/i.test(local))
        return 'cache';
      if (root === 'Intermediate' && /^(?:TargetInfo\.json|PipInstall\/(?:extra_urls\.txt|Lib\/site-packages\/plugin_site_package\.pth|merged_requirements\.in|pyreqs_plugins\.list)|ShaderAutogen\/\w+\/AutogenShaderHeaders\.ush)$/.test(local))
        return 'archive';
      // Other recognized build outputs may be needed by the toolchain. Keep
      // them losslessly. E.g. a plain .obj might be a model, never discard it.
      if (root.endsWith('Intermediate') && /^Build\//.test(local) &&
          /\.(?:(?:json|cpp|rsp)(?:\.old)?|xml|txt|log|tlog|lib|exp|res|dll|pdb|modules|target|manifest|uht|timestamp|cs|h|obj|deps?|sarif|ubt)$/i.test(local))
        return 'archive';
    }
  };
}

function verify({ path, stat }) {
  const now = inspect(path);
  check(now && now.dev === stat.dev && now.ino === stat.ino && real(path) &&
    (stat.isDirectory() ? now.isDirectory() : file(now) && now.size === stat.size &&
      now.mtimeNs === stat.mtimeNs && now.ctimeNs === stat.ctimeNs), changed);
}

// Enumerate the physical tree as well as the index. In particular, Git can
// collapse an entire ignored subtree into a single status line.
function inventory(version, git) {
  const root = version.task.path;
  const tracked = records(git(['ls-files', '-z']));
  const remaining = new Set(tracked);
  const classify = recyclePolicy(version, tracked);
  const files = [], dirs = [];
  const volume = inspect(root).dev;
  const visit = (path, prefix, stat) => {
    check(stat?.isDirectory() && stat.dev === volume && real(path), changed);
    const before = remaining.size;
    for (const part of readdirSync(path).sort()) {
      const name = prefix + part;
      check(!/[\x00-\x1f\\/:]|[. ]$/.test(part) && (part.toLowerCase() !== '.git' || name === '.git'),
        '工作区有嵌套仓库或无效路径');
      const child = join(path, part), info = inspect(child);
      check(info && !info.isSymbolicLink() && info.dev === volume, '工作区存在链接或异常路径');
      if (info.isDirectory()) {
        visit(child, name + '/', info);
        continue;
      }
      check(file(info), '工作区含硬链接或特殊文件');
      const kind = name === '.git' || remaining.delete(name) ? 'tracked' : classify(name);
      check(kind, '需要人工核对未识别的文件：' + name.slice(0, 350));
      files.push({ name, path: child, stat: info, kind });
    }
    if (prefix && remaining.size === before) dirs.push({ path, stat });
  };
  visit(root, '', inspect(root));
  check(!remaining.size, '工作区中的受控文件不完整');
  const extras = files.filter(f => f.kind !== 'tracked');
  if (extras.length) {
    const names = extras.map(f => f.name).join('\0') + '\0';
    check(git(['check-ignore', '-z', '--stdin'], names, undefined, true) === names, '工作区存在未跟踪的文件');
  }
  return { files, dirs, extras };
}

function digest(entry) {
  verify(entry);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(entry.path, 'r');
  try {
    let count;
    while ((count = readSync(fd, buffer, 0, buffer.length)) > 0) hash.update(buffer.subarray(0, count));
  } finally { closeSync(fd); }
  verify(entry);
  return hash.digest('hex');
}

function archiveFiles(version, files) {
  if (!files.length) return;
  const root = area(version.cwd, version.space);
  const id = version.task.name.split('/').at(-1);
  const checked = new Map();
  function directory(path) {
    if (checked.has(path)) return;
    if (path !== root) {
      directory(dirname(path));
      verify(checked.get(dirname(path)));
      if (!inspect(path)) mkdirSync(path, { mode: 0o700 });
    }
    const stat = inspect(path);
    check(stat?.isDirectory() && real(path) && !inspect(join(path, '.git')), '归档路径异常，禁止回收');
    checked.set(path, { path, stat });
  }
  const entries = files.map(f => ({ name: f.name, bytes: Number(f.stat.size), sha256: digest(f) }));
  const manifest = JSON.stringify({ branch: version.task.name, tip: version.tip, merged: version.merged, files: entries }, null, 2);
  const hash = createHash('sha256').update(manifest).digest('hex');
  const archive = join(root, 'archive', 'job-' + id, hash.slice(0, 16));
  // A canceled worker may have already saved some files. Reuse only exact
  // matches, never overwrite a preexisting archive or traverse a junction.
  function save(name, expected, write) {
    const path = join(archive, name);
    directory(dirname(path));
    verify(checked.get(dirname(path)));
    if (!inspect(path)) write(path);
    const entry = { path, stat: inspect(path) };
    check(file(entry.stat) && digest(entry) === expected, '归档内容或校验值不匹配');
    checked.set(path, entry);
  }
  for (const [i, source] of files.entries()) {
    verify(source);
    save(source.name, entries[i].sha256, path => copyFileSync(source.path, path, constants.COPYFILE_EXCL));
  }
  save('manifest.json', hash, path => writeFileSync(path, manifest, { flag: 'wx', flush: true }));
  return { archive, verifyAll: () => { for (const item of checked.values()) verify(item); } };
}

const size = files => files.reduce((sum, f) => sum + Number(f.stat.size), 0);

// Called only for an accepted, idle delivery selected by the scheduler. The
// caller must recheck its lease, acceptance and project settings at each gate.
export async function recycleTask(version, confirm) {
  const result = { state: 'skipped', bytes: 0, files: 0, archive: null, archived: 0, archiveBytes: 0 };
  try {
    check(version.state === 'merged', '仅允许自动回收已合入的交付');
    const { task, cwd } = version;
    const { git } = checkout(version);
    const sameBranch = () => check(mainRepo(cwd)(['symbolic-ref', '--quiet', '--short', 'HEAD']).trimEnd() === task.targetBranch,
      '正式工程已切换分支');
    sameBranch();
    const { files, dirs, extras } = inventory(version, git);
    if (!await confirm()) return null;
    const keep = extras.filter(f => f.kind === 'archive');
    const saved = archiveFiles(version, keep);
    if (saved) Object.assign(result, { archive: saved.archive, archived: keep.length, archiveBytes: size(keep) });
    checkCheckoutAccess(task.path, files.map(f => f.name), { exclusive: true, retries: version.retries ?? 0 });
    if (!await confirm()) return null;
    // Reject even a new ignored file, changed inode, branch move or new lock
    // before unlinking anything. Git itself performs the final clean removal.
    sameBranch();
    const current = inventory(version, checkout(version).git);
    check(current.files.length === files.length && current.files.every((f, i) =>
      f.name === files[i].name && f.kind === files[i].kind), changed);
    for (const item of [...files, ...dirs]) verify(item);
    saved?.verifyAll();
    if (!await confirm()) return null;
    saved?.verifyAll();
    for (const item of extras) {
      verify(item);
      unlinkSync(item.path);
      result.removed = (result.removed || 0) + 1;
    }
    for (const dir of dirs) {
      verify(dir);
      rmdirSync(dir.path);
    }
    const { branch } = retireTask(version);
    Object.assign(result, { state: 'done', branch, bytes: size(files) - result.archiveBytes, files: files.length });
  } catch (e) {
    result.reason = e.safe || e.status ? e.message : '工作区或归档无法检查，请核对磁盘空间、路径、权限和占用状态';
    if (e.recovery === 'retry' || ['EBUSY', 'EAGAIN', 'ETIMEDOUT', 'EMFILE', 'ENFILE'].includes(e.code))
      result.retryable = true;
  }
  return result;
}
