import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { executable as codex } from './codex-rpc.mjs';
import { executable as claude } from './claude.mjs';

function runnable(file) {
  try {
    if (!isAbsolute(file) || !statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

export function findCli(name, env = process.env, home = homedir()) {
  const win = process.platform === 'win32';
  const paths = (env.PATH || '').split(delimiter).map(p => p.replaceAll('"', ''));
  if (name === 'agy') {
    if (win && env.LOCALAPPDATA) paths.push(join(env.LOCALAPPDATA, 'agy', 'bin'));
    paths.push(join(home, '.local', 'bin'));
  }
  return paths.filter(isAbsolute).map(dir => join(dir, name + (win ? '.exe' : ''))).find(runnable);
}

// Inspect files only. Starting the board must never launch a model or request credentials.
export async function detect(antigravity = !!findCli('agy')) {
  const result = { antigravity };
  for (const [id, resolve] of [['codex', codex], ['claude', claude]]) {
    try {
      const file = await resolve();
      result[id] = file && (isAbsolute(file) ? runnable(file) : !!findCli(file));
    } catch { result[id] = false; }
  }
  return result;
}
