import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { key } from './resources.mjs';

// Commands are trusted local administrator configuration outside game worktrees.
// No executable, argument, path or shell text is accepted from an HTTP request.
export function loadValidators(path) {
  const map = new Map();
  if (!existsSync(path)) return map;
  const list = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(list)) throw new Error('validators.json 应为列表');
  for (const entry of list) {
    const { project, program, args = [], auto = false, minPassed = 0 } = entry;
    if (typeof project !== 'string' || !isAbsolute(project) || typeof program !== 'string' ||
        !isAbsolute(program) || !Array.isArray(args) || args.some(x => typeof x !== 'string' || x.includes('\0')) ||
        typeof auto !== 'boolean' || !Number.isSafeInteger(minPassed) || minPassed < 0 ||
        map.has(key(project))) throw new Error('validators.json 中的工程或验证程序配置无效');
    map.set(key(project), { program, args, auto, minPassed });
  }
  return map;
}

export function validateBuild(validator, version) {
  return new Promise((resolve, reject) => {
    const { verifyPath, plan, ticket } = version;
    let output = '';
    const save = data => { output = (output + data).slice(-6000); };
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|QUESTBOARD_)/i.test(k)));
    const child = spawn(validator.program, validator.args, {
      shell: false, windowsHide: true, cwd: verifyPath, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, QB_CANDIDATE: plan.candidate, QB_TARGET: plan.target, QB_TICKET: String(ticket),
        QB_VERIFY_DIR: verifyPath },
    });
    child.stdout.setEncoding('utf8').on('data', save);
    child.stderr.setEncoding('utf8').on('data', save);
    child.once('error', () => reject(Object.assign(new Error('验证程序启动失败，请检查本机配置'), { status: 409 })));
    child.once('close', code => {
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
          return resolve({ code: 2, note: '验证回执缺失、版本不符或测试范围异常，需人工复核。\n' + text });
        }
      }
      resolve({ code, note: text });
    });
  });
}
