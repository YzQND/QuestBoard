import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { engineProfile, legacyChannel } from './engines.mjs';
import { key } from './paths.mjs';
import { status } from './git.mjs';
import { mainRepo } from './worktrees.mjs';

// Commands are provisioned by the operator, never by a task, repository or HTTP request.
export function loadBuilders(path) {
  const builders = new Map();
  if (!existsSync(path)) return builders;
  const entries = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  const absolute = value => typeof value === 'string' && isAbsolute(value) && !value.includes('\0');
  const invalid = 'builders.json 中的工程或编译程序配置无效';
  if (!Array.isArray(entries)) throw new Error(invalid);
  for (const { project, program, args = [] } of entries) {
    if (!absolute(project) || !absolute(program) || !Array.isArray(args) ||
        args.some(s => typeof s !== 'string' || s.includes('\0')) || builders.has(key(project))) throw new Error(invalid);
    builders.set(key(project), { program, args });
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
export function buildMain({ cwd, builder, ticket, commit, branch }) {
  const result = (state, message, code = null) => ({ state, message, code, commit, time: Date.now() });
  if (engineProfile('auto', cwd) !== 'unreal') return null;
  if (!builder) return result('unconfigured', '主工程代码已更新，未配置自动编译，请先编译主工程再验收');
  const git = mainRepo(cwd);
  const current = () => {
    const snapshot = status(git, { light: true });
    return snapshot.head === commit && snapshot.branch === branch && !snapshot.dirty.length && !snapshot.ignored.length;
  };
  const changed = () => result('failed', '主工程版本或工作目录已变化，请核对后重新编译');
  if (!current()) return changed();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|QUESTBOARD_|QB_)/i.test(k)));
  const run = spawnSync(builder.program, builder.args, {
    cwd, shell: false, windowsHide: true, stdio: 'ignore', timeout: 30 * 60 * 1000,
    env: { ...env, QB_CANDIDATE: commit, QB_PROJECT_DIR: cwd, QB_TICKET: String(ticket) },
  });
  if (run.error?.code === 'ETIMEDOUT') return result('failed', '主工程编译超时，请检查编译进程和日志');
  if (run.error || run.status !== 0) {
    const code = run.error?.code || run.signal || run.status;
    return result('failed', '主工程编译失败（' + code + '），请检查编译日志后重新编译', code);
  }
  if (!current()) return changed();
  return result('succeeded', '主工程编译成功', 0);
}
