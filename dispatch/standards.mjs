import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultStandardsDir, ensure } from './queue.mjs';
import { scopes } from './resources.mjs';

const unsafe = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

export function standardsDirectory(cwd, value) {
  ensure(typeof value === 'string' && !unsafe.test(value), '请填写工程内的制作标准目录', 400);
  const [dir] = scopes(cwd, [value.trim() || defaultStandardsDir]);
  let info;
  try { info = lstatSync(join(cwd, dir), { throwIfNoEntry: false }); }
  catch { ensure(false, '无法访问制作标准目录', 400); }
  ensure(!info || info.isDirectory(), '制作标准路径必须是目录', 400);
  return dir;
}

// Inspect only directory entries and file metadata. The agent reads selected
// documents in its own workspace, using their location to resolve image links.
function fileVersion(cwd, path) {
  scopes(cwd, [path]);
  const info = lstatSync(join(cwd, path), { bigint: true });
  ensure(info.isFile() && info.size > 0n, '制作标准文件为空或不可用', 400);
  return `${info.mtimeNs}:${info.size}`;
}

export function listStandards(cwd, value) {
  const dir = standardsDirectory(cwd, value);
  let entries;
  try { entries = readdirSync(join(cwd, dir), { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return { standards: [], warning: '尚未创建制作标准目录 ' + dir };
    ensure(false, '无法读取制作标准目录', 400);
  }
  const found = new Map();
  const warnings = new Set();
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || !/\.md$/i.test(entry.name)) continue;
    const name = entry.name.slice(0, -3).replace(/制作标准$/, '').trim();
    const path = dir + '/' + entry.name;
    const key = name.toLowerCase();
    try {
      ensure(name && !unsafe.test(path) && !entry.name.includes('\\'), '无效的标准名称', 400);
      const version = fileVersion(cwd, path);
      if (found.has(key)) {
        warnings.add(`「${name}」有同名标准，请只保留一份`);
        found.set(key, null);
      } else found.set(key, { name, path, version });
    } catch { warnings.add('已跳过空文件、链接或无效的标准文件'); }
  }
  const standards = [...found.values()].filter(Boolean).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return { standards, warning: [...warnings].join('。') };
}

// Never copy prompt text or arbitrary paths from a dispatch request.
export function selectStandards(config, selection = []) {
  ensure(Array.isArray(selection), '制作标准选择无效', 400);
  if (!selection.length) return [];
  const { standards } = listStandards(config.cwd, config.standardsDir);
  const available = new Map(standards.map(item => [item.path, item]));
  return selection.map(choice => {
    const item = available.get(choice?.path);
    ensure(item && item.version === choice.version && item.name === choice.name,
      '制作标准已变化或选择无效，请重新打开分派窗口');
    available.delete(item.path);
    return item;
  });
}

export function checkStandards(job) {
  for (const item of job.standards) {
    try {
      if (fileVersion(job.cwd, item.path) === item.version) continue;
    } catch { /* A missing file or a new junction invalidates the selection too. */ }
    ensure(false, `制作标准「${item.name}」已变化或不可用，请核对后重新分派`, 400);
  }
}
