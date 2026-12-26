import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { commitGit, manifest, refuse, status } from './git.mjs';
import { asset, key, overlap, scopes } from './resources.mjs';
import { mainRepo } from './worktrees.mjs';

export const maxText = 512 * 1024;
const textFile = /\.(txt|md|markdown|c|cpp|cc|h|hpp|cs|ini|cfg|conf|json|uproject|uplugin|usf|ush|hlsl|glsl|xml|csv|tsv|toml|ya?ml|py|js|jsx|ts|tsx|mjs|css|html|lua|gd|sql|rs|go|log)$/i;
const protectedPath = /(^|\/)(?:\.(?:git[^/]*|svn|hg|codex|agents|questboard|ssh|aws|env|npmrc|pypirc|netrc|gnupg)|id_(?:rsa|ed25519|ecdsa)|[^/]*\.(?:key|pem|pfx|p12))(?=$|\/|\.)/i;
const digest = x => createHash('sha256').update(x).digest('hex');

export function safePath(cwd, path) {
  const normalized = scopes(cwd, [path])[0];
  if (normalized !== path || protectedPath.test(path)) {
    refuse('请选择工程内普通文件，不能访问版本元数据、凭据或链接');
  }
  return path;
}

function writeAllowed(locks, path) {
  const owner = locks.find(l => !l.path || overlap(key(l.path), key(path)));
  if (owner) refuse('该文件已由需求 #' + owner.ticket + ' 占用');
}

function fingerprint(cwd, path) {
  const file = join(cwd, path);
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return 'deleted';
  if (!info.isFile() || info.nlink !== 1n) refuse('不支持链接或特殊文件');
  return digest([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'));
}

function fileKey(cwd, head, path, flag) {
  return digest([head, path, flag, fingerprint(cwd, path)].join('\0'));
}

export function scanFiles({ cwd }) {
  const git = mainRepo(cwd);
  const { head, branch, changes, staged, ignored } = status(git, { light: true });
  const reserved = new Set(staged);
  const list = changes.slice(0, 2000).map(({ path, flag }) => {
    let version = '';
    try {
      safePath(cwd, path);
      if (!reserved.has(path)) version = fileKey(cwd, head, path, flag);
    } catch { /* A link, a protected file or a racing change stays read only. */ }
    return { path, flag, staged: reserved.has(path), version };
  });
  const log = git(['log', '-10', '--format=%H%x09%s']).trim().split('\n')
    .map(line => ({ id: line.split('\t')[0], title: line.slice(line.indexOf('\t') + 1, 380) }));
  return { head, branch, changes: list, total: changes.length, hidden: ignored.length, log };
}

export function folderFiles({ cwd, path = '', offset = 0 }) {
  const git = mainRepo(cwd);
  if (path) safePath(cwd, path);
  if (!Number.isSafeInteger(offset) || offset < 0) refuse('目录页无效');
  const all = readdirSync(join(cwd, path), { withFileTypes: true })
    .filter(entry => entry.isDirectory() || entry.isFile())
    .map(entry => ({ name: entry.name, dir: entry.isDirectory(),
      path: path ? path + '/' + entry.name : entry.name }))
    .filter(entry => !entry.name.startsWith('.') && !protectedPath.test(entry.path + '/'))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  const entries = all.slice(offset, offset + 250);
  const input = entries.map(e => e.path).join('\0');
  const ignored = new Set(input ? git(['check-ignore', '-z', '--stdin'], input + '\0', undefined, true).split('\0') : []);
  return { path, total: all.length, entries: entries.map(e => ({
    ...e, ignored: ignored.has(e.path), editable: !e.dir && textFile.test(e.path) && !ignored.has(e.path),
  })) };
}

function editable(git, cwd, path) {
  safePath(cwd, path);
  if (!textFile.test(path)) refuse('仅支持编辑常用源码、配置和文档类文本文件');
  if (git(['check-ignore', '--no-index', '-z', '--stdin'], path + '\0', undefined, true)) refuse('忽略文件不能在这里编辑');
  const attr = git(['check-attr', '-z', '--stdin', 'filter'], path + '\0').split('\0')[2];
  if (attr !== 'unset' && attr !== 'unspecified') refuse('该文件使用外部过滤器，请使用原编辑器');
}

export function readText(cwd, path) {
  const file = join(cwd, path);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxText) refuse('仅支持 512 KiB 以内的普通文本文件');
  const bytes = readFileSync(file);
  if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) refuse('仅支持 UTF-8 文本');
  return { bytes, version: digest(bytes) };
}

export function openFile({ cwd, path }) {
  const git = mainRepo(cwd);
  editable(git, cwd, path);
  const { bytes, version } = readText(cwd, path);
  const text = bytes.toString('utf8');
  return { path, text: text.replace(/^\uFEFF/, ''), version };
}

export function viewDiff({ cwd, path, job, resolution }) {
  const git = mainRepo(cwd);
  safePath(cwd, path);
  if (asset(path)) return { diff: '', notice: '二进制资产请用原编辑器比较。' };
  if (!job && !git(['ls-files', '-z', '--', path])) {
    if (!existsSync(join(cwd, path))) return { diff: '', notice: '文件已不存在，请刷新列表。' };
    editable(git, cwd, path);
    const { bytes } = readText(cwd, path);
    const data = bytes.toString('utf8');
    return { diff: data.slice(0, 90000).split(/\r?\n/).map(line => '+' + line).join('\n').slice(0, 100000),
      notice: data.length > 90000 ? '新文件预览已截断' : '新增文件' };
  }
  const seed = job?.repair?.seed ?? job?.operation?.resolve?.head;
  if (resolution && !seed) refuse('找不到合并修复的起始版本');
  const args = resolution ? [seed, job.tip] :
    job ? [job.plan?.target ?? job.task.base, job.plan?.candidate ?? job.tip] : ['HEAD'];
  const text = git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', ...args, '--', path]);
  return { diff: text.slice(0, 100000), notice: text.length > 100000 ? '仅显示前 10 万字符' : '' };
}

export function saveFile({ cwd, locks, path, text, version }) {
  const git = mainRepo(cwd);
  editable(git, cwd, path);
  writeAllowed(locks, path);
  if (version === null && git(['ls-files', '-z', '--', path])) refuse('此路径已存在或在版本库中，请先检查');
  return saveText({ cwd, path, text, version, gitDir: git.dir });
}

// Run Git outside the chat transaction. The final path, grant and contents
// are checked together on the host immediately before replacing the file.
export function checkChatFile({ cwd, path, create }) {
  const git = mainRepo(cwd);
  editable(git, cwd, path);
  if (create && git(['ls-files', '-z', '--', path])) refuse('此路径在版本库中，请先核对本地删除');
  if (git(['diff', '--cached', '--name-only', '-z', '--', path])) refuse('文件已暂存，请先核对本地变更');
}

export function saveText({ cwd, path, text, version, gitDir }) {
  if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > maxText) refuse('文本无效或超过 512 KiB');
  const file = join(cwd, path);
  if (!lstatSync(dirname(file)).isDirectory()) refuse('请在已有目录下创建文件');
  if (version === null) {
    if (existsSync(file)) refuse('此路径已存在或在版本库中，请先检查');
    writeFileSync(file, text, { flag: 'wx' });
  } else {
    const before = readText(cwd, path);
    if (version !== before.version) refuse('磁盘上的文件已更新，请重新打开并核对差异');
    const source = before.bytes.toString('utf8');
    if (source.startsWith('\uFEFF')) text = '\uFEFF' + text;
    if (source.includes('\r\n')) text = text.replace(/\r?\n/g, '\r\n');
    const id = randomUUID();
    const tmp = join(dirname(file), '.qb-' + id + '.tmp');
    writeFileSync(tmp, text, { flag: 'wx', mode: lstatSync(file).mode });
    try {
      if (gitDir) {
        const backup = join(gitDir, 'questboard-edits');
        if (!existsSync(backup)) mkdirSync(backup);
        if (!lstatSync(backup).isDirectory()) refuse('备份目录异常');
        copyFileSync(file, join(backup, id + '.bak'));
        writeFileSync(join(backup, id + '.json'), JSON.stringify({ path, version, time: Date.now() }), { flag: 'wx' });
      }
      safePath(cwd, path);
      if (readText(cwd, path).version !== version) refuse('保存期间文件被修改，已取消覆盖');
      renameSync(tmp, file);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }
  return { path, version: digest(Buffer.from(text)) };
}

export function commitFiles({ cwd, locks, head, branch, files, message, ticket }) {
  if (!Array.isArray(files) || files.length > 256 || typeof message !== 'string' || !message.trim() || message.length > 1000) {
    refuse('请勾选具体文件并填写提交说明');
  }
  const paths = manifest(cwd, files.map(f => f?.path));
  const state = status(mainRepo(cwd), { light: true });
  if (state.branch !== branch) refuse('正式分支已切换，请刷新后重新选择');
  const flags = new Map(state.changes.map(f => [f.path, f.flag]));
  const confirm = current => {
    if (head !== current) refuse('主线已更新，请刷新后重新选择');
    for (const file of files) {
      writeAllowed(locks, safePath(cwd, file.path));
      if (!flags.has(file.path) || !file.version || file.version !== fileKey(cwd, head, file.path, flags.get(file.path))) {
        refuse('文件在勾选后发生变化，请重新核对：' + file.path);
      }
    }
  };
  confirm(state.head);
  const note = ticket ? message.trim() + '\n\nQuestBoard-Ticket: #' + ticket : message;
  const commit = commitGit(cwd, { head, branch, dirty: [] }, paths, note, { confirm });
  return { commit, files: paths };
}
