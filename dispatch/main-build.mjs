import { runBuildProcess } from './validator.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { engineProfile, legacyChannel } from './engines.mjs';
import { key, projectArgs, runtimePath } from './paths.mjs';
import { hash, status } from './git.mjs';
import { mainReady, mainRepo } from './worktrees.mjs';

// Commands are provisioned by the operator, never by a task, repository or HTTP request.
export function loadBuilders(path) {
  const builders = new Map();
  if (!existsSync(path)) return builders;
  const entries = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  const absolute = value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0');
  const invalid = 'builders.json 中的工程或编译程序配置无效';
  if (!Array.isArray(entries)) throw new Error(invalid);
  for (const { project: folder, program, args = [], timeoutSeconds = 1800 } of entries) {
    const project = runtimePath(folder);
    if (!absolute(project) || !absolute(program) || !Array.isArray(args) ||
        !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds * 1000 > 0x7fffffff ||
        args.some(s => typeof s !== 'string' || s.includes('\0')) || builders.has(key(project))) throw new Error(invalid);
    builders.set(key(project), { program, args: projectArgs(project, args), timeoutSeconds });
  }
  return builders;
}

// The actual target-to-candidate change set includes renames, deletes and repair deliveries.
export function needsMainBuild(v) {
  return legacyChannel(v) && v.plan.delta?.some(file =>
    /\.(?:uproject|uplugin)$/i.test(file) ||
    /^(?:Source|Plugins\/.+\/Source)\/.+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ixx|inc|cs|rc|lib)$/i.test(file));
}

// Run in a worker while the publisher still owns the main checkout and editor lane.
// A build error cannot undo a completed fast-forward or request a second merge.
export async function buildMain({ cwd, builder, ticket, commit, branch, retry = false, pending = [] }) {
  const result = (state, message, code = null) => ({ state, message, code, commit, time: Date.now() });
  if (engineProfile('auto', cwd) !== 'unreal') return null;
  if (!builder) return result('unconfigured', '主工程代码已更新，未配置自动编译，请先编译主工程再验收');
  const git = mainRepo(cwd);
  const contains = (base, tip) => {
    if (!hash.test(base) || !hash.test(tip)) return false;
    if (base === tip) return true;
    git(['merge-base', '--is-ancestor', base, tip], undefined, undefined, true);
    return git.lastStatus === 0;
  };
  if (retry) {
    const head = status(git, { light: true }).head;
    if (!contains(commit, head)) return result('failed', '当前主线不包含这次合入，请核对版本');
    commit = head;
  }
  const current = () => {
    const snapshot = status(git, { light: true });
    return snapshot.head === commit && snapshot.branch === branch && mainReady(snapshot);
  };
  const changed = () => result('failed', '主工程版本或工作目录已变化，请核对后重新编译');
  if (!current()) return changed();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|QUESTBOARD_|QB_)/i.test(k)));
  const run = await runBuildProcess(builder, cwd, {
    ...env, QB_CANDIDATE: commit, QB_PROJECT_DIR: cwd, QB_TICKET: String(ticket),
  });
  if (run.timedOut) {
    const message = run.stopped ? '主工程编译超时，编译进程已停止，请检查日志后重试'
      : '主工程编译超时，无法确认进程已退出，已暂停调度。请检查编译进程和日志后重试';
    return { ...result('failed', message, 'ETIMEDOUT'), uncertain: !run.stopped };
  }
  if (run.error || run.code !== 0) {
    const code = run.error?.code || run.signal || run.code;
    return result('failed', '主工程编译失败（' + code + '），请检查编译日志后重新编译', code);
  }
  if (!current()) return changed();
  const success = result('succeeded', '主工程编译成功', 0);
  // A subsequent fix can satisfy older failures, only on the same branch
  // and only when those commits are actually in the successfully built HEAD.
  if (pending.length) success.covered = pending.filter(base => contains(base, commit));
  return success;
}
