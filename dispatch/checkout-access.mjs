import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { legacyChannel } from './engines.mjs';
import { refuse } from './git.mjs';

// A Windows reader can allow sharing for writes but not for replacement.
// Ask for DELETE access on the existing files and immediately close the handles.
// No writes, renames or DeleteOnClose. Pass validated paths as stdin, never code.
const checkFiles = exclusive => `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$rights = [Security.AccessControl.FileSystemRights]'ReadData, Delete'
$share = [IO.FileShare]'${exclusive ? 'None' : 'ReadWrite, Delete'}'
while ($null -ne ($path = [Console]::ReadLine())) {
  try {
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReadOnly) {
      [Console]::WriteLine(${exclusive ? "'readonly'" : '5'})
      continue
    }
    $handle = [IO.FileStream]::new($path, [IO.FileMode]::Open, $rights, $share, 1, [IO.FileOptions]::None)
    $handle.Dispose()
    [Console]::WriteLine(0)
  } catch {
    [Console]::WriteLine(($_.Exception.GetBaseException().HResult -band 65535))
  }
}`;

const cacheBatchSize = 512;
const transient = new Set(['32', '33', '170', '121', 'EAGAIN', 'EBUSY', 'ETIMEDOUT', 'EMFILE', 'ENFILE']);
const accessReasons = {
  readonly: '缓存文件为只读', 5: '访问缓存文件被拒绝', 32: '缓存文件被占用', 33: '缓存文件被锁定',
  2: '缓存文件已不存在', 3: '缓存目录已不存在', 206: '缓存路径过长', 121: '访问缓存文件超时', 170: '缓存设备忙',
};

// The entire preflight must succeed before the worker asks for deletion approval.
// A slow batch gets more time on retry. Never run an unbounded child process.
export function checkCacheBatches(paths, retries, probe) {
  const total = Math.ceil(paths.length / cacheBatchSize);
  for (let i = 0; i < paths.length; i += cacheBatchSize) {
    const part = paths.slice(i, i + cacheBatchSize);
    const batch = (i / cacheBatchSize + 1) + '/' + total;
    // Allow 12 s for PowerShell startup, 40 ms per file, plus 15 s per retry.
    const seconds = Math.min(90, 12 + Math.ceil(part.length / 25) + 15 * retries);
    const result = probe(part, seconds * 1000);
    const codes = result.stdout ? result.stdout.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    if (result.error?.code === 'ETIMEDOUT') {
      refuse(`缓存检查第 ${batch} 批超时（${seconds} 秒，本批已返回 ${codes.length}/${part.length}）`, 'retry');
    }
    if (result.error || result.status !== 0) {
      const code = result.error?.code || result.signal || 'exit ' + result.status;
      refuse(`缓存检查第 ${batch} 批执行失败（PowerShell ${code}）`, transient.has(code) ? 'retry' : undefined);
    }
    if (codes.length !== part.length || codes.some(code => !/^(?:readonly|\d+)$/.test(code))) {
      refuse(`缓存检查第 ${batch} 批返回异常（收到 ${codes.length}/${part.length}）`);
    }
    // A permanent error in the batch takes precedence over a sharing violation.
    let index = codes.findIndex(code => code !== '0' && !transient.has(code));
    if (index < 0) index = codes.findIndex(code => code !== '0');
    if (index < 0) continue;
    const code = codes[index];
    const reason = accessReasons[code] || '缓存文件检查失败';
    const detail = code === 'readonly' ? '' : '（Win32 ' + code + '）';
    refuse(reason + detail + '：' + part[index].slice(0, 360), transient.has(code) ? 'retry' : undefined);
  }
}

export function checkCheckoutAccess(cwd, paths, { exclusive = false, engineProfile, task = false, retries = 0 } = {}) {
  if (process.platform !== 'win32' || !paths.length) return;
  const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
  const unavailable = '无法检查正式工程的文件占用，请检查 Windows PowerShell 是否可用。本次未写入。';
  if (!root || !isAbsolute(root)) refuse(exclusive ? '缓存检查无法定位 Windows PowerShell' : unavailable);
  const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const probe = (files, timeout) => spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', checkFiles(exclusive)], {
    input: files.map(file => join(cwd, file)).join('\n') + '\n',
    cwd: import.meta.dirname, encoding: 'utf8', windowsHide: true, timeout,
  });
  if (exclusive) return checkCacheBatches(paths, retries, probe);
  const result = probe(paths, 30000);
  const codes = result.stdout?.trim().split(/\r?\n/);
  if (result.error || result.status !== 0 || codes?.length !== paths.length ||
      codes.some(code => !/^\d+$/.test(code))) refuse(unavailable);
  const blocked = paths.filter((_, i) => codes[i] !== '0');
  if (!blocked.length) return;
  const names = blocked.slice(0, 3).join('、') + (blocked.length > 3 ? ' 等 ' + blocked.length + ' 个文件' : '');
  if (task) refuse('任务工作区文件被占用或无法替换，请检查后重试：' + names);
  const hint = codes.some(code => code === '32' || code === '33')
    ? (legacyChannel({ engineProfile }) ? '请关闭打开正式工程的 UE 或其他占用程序' : '请关闭打开正式工程的编辑器或其他占用程序')
    : '请检查文件是否只读、已移动或缺少权限';
  refuse('合入前检查未通过，无法替换 ' + names + '。本次未写入。' + hint + '，再点「重试合入」。',
    codes.every(code => ['0', '32', '33'].includes(code)) ? 'retry' : undefined);
}
