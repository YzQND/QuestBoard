// The launcher stays in the original console and never loads native add-ons.
// Only the service process opens SQLite and sharp, so they are unlocked before replacement.
import { fork } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { root } from './update.mjs';

function start(args, trial = false) {
  const child = fork(join(root, trial ? 'src/server.mjs' : 'src/service.mjs'), trial ? ['--trial'] : args, { windowsHide: true });
  let plan;
  const ready = new Promise(resolve => {
    child.on('message', msg => {
      if (msg.type === 'ready') resolve(msg.version);
      if (msg.type === 'update') plan = msg.plan;
    });
  });
  const done = once(child, 'exit').then(([code]) => ({ code, plan }));
  return { child, ready, done };
}

async function verify(run, version, url) {
  const signal = AbortSignal.timeout(45000);
  const started = await Promise.race([run.ready, run.done, once(signal, 'abort')]);
  if (started !== version) throw new Error('Updated service did not start with the expected version');
  for (const path of ['/api/health', '/api/projects', '/', '/board.js', '/button-help.js', '/markdown-it.js', '/lucide.js']) {
    const response = await fetch(url + path, { signal, redirect: 'error' });
    if (!response.ok || !(await response.arrayBuffer()).byteLength) throw new Error('Startup check failed: ' + path);
  }
}

// Rename only the shipped program entries. The installation directory, custom
// files beside the program, and the actual data directory always stay in place.
async function replace({ dir, url }, { id, version, previous, staging, candidate }) {
  const backup = join(root, '.questboard-backups', new Date().toISOString().replace(/[:.]/g, '-') + '-' + id.slice(0, 8));
  const program = join(backup, 'program');
  const data = join(backup, 'data');
  const moved = [];
  function move(from, to) {
    renameSync(from, to);
    moved.push([from, to]);
  }
  let run;
  let result;
  try {
    console.log('QuestBoard backup:', backup);
    mkdirSync(program, { recursive: true });
    cpSync(dir, data, { recursive: true, verbatimSymlinks: true });
    for (const name of readdirSync(candidate)) {
      const current = join(root, name);
      if (existsSync(current)) move(current, join(program, name));
      move(join(candidate, name), current);
    }
    run = start([], true);
    await verify(run, version, url);
    result = { id, ok: true, backup, message: '更新完成' };
  } catch (error) {
    console.error('Update failed, rolling back:', error);
    if (run) {
      run.child.kill();
      await run.done;
    }
    for (const [from, to] of moved.reverse()) renameSync(to, from);
    if (run) {
      // A failed migration can leave uncheckpointed pages from the new schema.
      for (const suffix of ['-wal', '-shm', '-journal']) rmSync(join(dir, 'questboard.sqlite' + suffix), { force: true });
      // Keep newly created settings for diagnosis without loading them into the old service.
      for (const name of ['agents.json', 'builders.json', 'runners.json', 'validators.json', 'update-settings.json']) {
        const file = join(dir, name);
        if (existsSync(file) && !existsSync(join(data, name))) renameSync(file, file + '.failed-' + id);
      }
      cpSync(data, dir, { recursive: true, verbatimSymlinks: true });
    }
    result = { id, ok: false, backup: run ? backup : null,
      message: run ? '更新失败，已恢复原版本和数据' : '无法备份或替换文件，请检查可用空间和目录权限' };
    run = start([], true);
    await verify(run, previous, url);
  }
  run.child.send({ type: 'result', result });
  try { rmSync(staging, { recursive: true, force: true }); } catch (error) { console.warn(error.message); }
  return run;
}

export async function supervise(profile) {
  profile.dir = realpathSync.native(profile.dir);
  let run = start(process.argv.slice(2));
  const stop = () => {
    if (run.child.connected) run.child.send({ type: 'shutdown' });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  for (;;) {
    const { code, plan } = await run.done;
    if (!plan || code) {
      process.exitCode = code ?? 1;
      return;
    }
    run = await replace(profile, plan);
  }
}
