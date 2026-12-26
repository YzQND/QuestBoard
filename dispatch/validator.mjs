import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { key } from './resources.mjs';
import { projectArgs, runtimePath } from './paths.mjs';

const windows = process.platform === 'win32';
const defaultTimeout = 1800;

// Commands are trusted local administrator configuration outside game worktrees.
// No executable, argument, path or shell text is accepted from an HTTP request.
export function loadValidators(path) {
  const map = new Map();
  if (!existsSync(path)) return map;
  const list = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(list)) throw new Error('validators.json 应为列表');
  for (const entry of list) {
    const { program, args = [], auto = false, minPassed = 0, timeoutSeconds = defaultTimeout } = entry;
    const project = runtimePath(entry.project);
    if (typeof project !== 'string' || !isAbsolute(project) || typeof program !== 'string' ||
        !isAbsolute(program) || !Array.isArray(args) || args.some(x => typeof x !== 'string' || x.includes('\0')) ||
        typeof auto !== 'boolean' || !Number.isSafeInteger(minPassed) || minPassed < 0 ||
        !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds * 1000 > 0x7fffffff ||
        map.has(key(project))) throw new Error('validators.json 中的工程或验证程序配置无效');
    map.set(key(project), { program, args: projectArgs(project, args), auto, minPassed, timeoutSeconds });
  }
  return map;
}

// A validator can launch an editor. A timeout cannot release the shared lane
// until the tree has been stopped and the original child's pipes have closed.
function stopTree(child) {
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); return true; }
    catch { return false; }
  }
  // Never reuse a PID after the original process has exited.
  if (child.exitCode !== null || child.signalCode || !isAbsolute(process.env.SystemRoot ?? '')) return false;
  const tool = join(process.env.SystemRoot, 'System32', 'taskkill.exe');
  return new Promise(resolve => execFile(tool, ['/PID', String(child.pid), '/T', '/F'],
    { windowsHide: true, timeout: 5000 }, error => resolve(!error)));
}

// Keep inherited pipes open until any compiler or editor subprocess also exits.
// The same timeout and tree shutdown apply to validation and post-merge builds.
export function runBuildProcess({ program, args, timeoutSeconds = defaultTimeout }, cwd, env, save) {
  return new Promise(resolve => {
    const child = spawn(program, args, {
      shell: false, windowsHide: true, detached: !windows, cwd, stdio: ['ignore', 'pipe', 'pipe'], env,
    });
    for (const stream of [child.stdout, child.stderr]) {
      if (save) stream.setEncoding('utf8').on('data', save);
      else stream.resume();
    }
    let timedOut = false;
    const timer = setTimeout(async () => {
      timedOut = true;
      const closed = new Promise(done => child.once('close', () => done(true)));
      let grace;
      const deadline = new Promise(done => { grace = setTimeout(() => done(false), 6000); });
      const stopped = await stopTree(child) && await Promise.race([closed, deadline]);
      clearTimeout(grace);
      if (!stopped) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      resolve({ timedOut, stopped });
    }, timeoutSeconds * 1000);
    child.once('error', error => {
      clearTimeout(timer);
      if (!timedOut) resolve({ error });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (!timedOut) resolve({ code, signal });
    });
  });
}

export async function validateBuild(validator, version) {
  const { verifyPath, plan, ticket } = version;
  let output = '';
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|QUESTBOARD_)/i.test(k)));
  const { code, error, timedOut, stopped } = await runBuildProcess(validator, verifyPath, {
    ...env, QB_CANDIDATE: plan.candidate, QB_TARGET: plan.target, QB_TICKET: String(ticket), QB_VERIFY_DIR: verifyPath,
  }, data => { output = (output + data).slice(-6000); });
  if (error) throw Object.assign(new Error('验证程序启动失败，请检查本机配置'), { status: 409 });
  if (timedOut) throw Object.assign(new Error(stopped ? '验证程序超时，进程已停止，请检查后重试'
    : '验证程序超时，无法确认进程已退出，请核对后释放验证通道'),
  { status: 409, validatorStopped: stopped, validatorUncertain: !stopped });
  const log = output.trim().replace(/\b(?:sk-[\w-]{12,}|Bearer\s+\S+|[0-9a-f]{48})\b/gi, '[已隐藏]');
  const text = '验证程序退出码 ' + (code ?? '未知') + (log ? '\n' + log : '');
  // A project can require an explicit machine-readable receipt. Never
  // trust a zero exit code if its receipt names another build or omits tests.
  const line = log.split(/\r?\n/).findLast(row => row.startsWith('QB_RESULT='));
  if ((code === 0 || code === 42) && (validator.minPassed || line)) {
    let receipt;
    try { receipt = JSON.parse(line.slice('QB_RESULT='.length)); } catch {}
    if (!receipt || receipt.candidate !== plan.candidate || typeof receipt.directory !== 'string' ||
        key(receipt.directory) !== key(verifyPath) ||
        ![receipt.passed, receipt.skipped, receipt.failed].every(n => Number.isSafeInteger(n) && n >= 0) ||
        receipt.skipped || (code === 0 && (receipt.failed || receipt.passed < validator.minPassed))) {
      return { code: 2, note: '验证回执缺失、版本不符或测试范围异常，需人工复核。\n' + text };
    }
  }
  return { code, note: text };
}
