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
      [Console]::WriteLine(5)
      continue
    }
    $handle = [IO.FileStream]::new($path, [IO.FileMode]::Open, $rights, $share, 1, [IO.FileOptions]::None)
    $handle.Dispose()
    [Console]::WriteLine(0)
  } catch {
    [Console]::WriteLine(($_.Exception.GetBaseException().HResult -band 65535))
  }
}`;

export function checkCheckoutAccess(cwd, paths, { exclusive = false, engineProfile, task = false } = {}) {
  if (process.platform !== 'win32' || !paths.length) return;
  const root = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR;
  const unavailable = '无法检查正式工程的文件占用，请检查 Windows PowerShell 是否可用。本次未写入。';
  if (!root || !isAbsolute(root)) refuse(unavailable);
  const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', checkFiles(exclusive)], {
    input: paths.map(file => join(cwd, file)).join('\n') + '\n',
    cwd: import.meta.dirname, encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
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
