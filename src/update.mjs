import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import pkg from '../package.json' with { type: 'json' };
import { latestRelease, prepareRelease } from './update-release.mjs';

export const version = pkg.version;
export const root = resolve(import.meta.dirname, '..');
const day = 24 * 60 * 60 * 1000;

function reject(message, status = 409) {
  throw Object.assign(new Error(message), { status });
}

// Backups and the staged program must never be inside the directory being copied.
export function installReason({ preview, dir }, base = root) {
  if (preview) return 'preview';
  if (existsSync(join(base, '.git'))) return 'git';
  if (process.platform !== 'win32') return 'platform';
  const data = realpathSync.native(dir);
  const fromData = relative(data, base);
  if (!isAbsolute(fromData) && fromData !== '..' && !fromData.startsWith('..' + sep)) return 'data';
  const first = relative(base, data).split(sep)[0].toLowerCase();
  if (['src', 'public', 'dispatch', 'node_modules', 'scripts', 'docs', 'sample', 'lab', 'runners', 'examples',
    '.questboard-backups'].includes(first)) return 'data';
  return '';
}

export class Updates {
  installing = false;
  result = null;
  checked = 0;
  latest = null;

  constructor(profile, busy) {
    this.busy = busy;
    this.reason = installReason(profile);
    this.file = join(profile.dir, 'update-settings.json');
    this.auto = !profile.preview;
    if (existsSync(this.file)) {
      try { this.auto = JSON.parse(readFileSync(this.file, 'utf8')).auto === true; }
      catch (error) { this.auto = false; console.warn(this.file, error.message); }
    }
  }

  status() {
    const { auto, reason, installing, latest, result } = this;
    return { version, auto, reason, installing, result, latest: latest && {
      version: latest.version, url: latest.url, notes: latest.notes, available: latest.available,
    } };
  }

  async command(action, body) {
    if (this.installing) reject('正在更新，请稍后再试');
    if (action === 'settings') {
      if (typeof body.auto !== 'boolean') reject('请选择是否自动检查更新', 400);
      writeFileSync(this.file, JSON.stringify({ auto: body.auto }) + '\n');
      this.auto = body.auto;
    } else if (action === 'check') {
      if (body.automatic && (!this.auto || Date.now() - this.checked < day)) return this.status();
      this.checking ??= latestRelease(version).finally(() => { this.checking = null; });
      this.latest = await this.checking;
      this.checked = Date.now();
    } else reject('找不到更新接口', 404);
    return this.status();
  }

  async prepare(target) {
    if (this.reason) reject('当前安装方式请手动升级');
    if (this.installing) reject('正在更新，请稍后再试');
    const release = this.latest;
    if (!release?.available || release.version !== target) reject('请先检查更新并确认版本');
    if (this.busy()) reject('还有任务或对话正在运行，请稍后再试');
    this.installing = true;
    let staging;
    try {
      staging = await mkdtemp(join(root, '.qb-update-'));
      const candidate = await prepareRelease(release, staging);
      // Work may have started while npm was running. Never interrupt a new job.
      if (this.busy()) reject('还有任务或对话正在运行，请稍后再试');
      return { id: randomUUID(), previous: version, version: target, staging, candidate };
    } catch (error) {
      this.installing = false;
      if (staging) await rm(staging, { recursive: true, force: true }).catch(console.error);
      if (error.status) throw error;
      console.error(error);
      reject('更新准备失败，请检查网络和安装目录的写入权限', 500);
    }
  }
}
