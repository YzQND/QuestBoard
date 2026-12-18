// Synthetic Git repositories for integration tests. Never infer a project from
// the environment or use the running service's URL, data or credentials.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qb-fixture-'));
  const cwd = join(dir, 'Game 工程');
  mkdirSync(cwd);
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));
  const write = (path, data, folder = cwd) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), data);
  };
  const read = (path, folder = cwd) => readFileSync(join(folder, path), 'utf8');
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  }).trimEnd();
  git('init', '-q', '-b', 'main');
  for (const [k, v] of Object.entries({ 'user.name': 'Studio', 'user.email': 'test@example.invalid',
    'core.autocrlf': 'false', 'commit.gpgSign': 'false', 'core.quotepath': 'false' })) git('config', k, v);
  write('Source/A.cpp', 'one\ntwo\nthree\nfour\nfive\n');
  write('Source/B.cpp', 'base\n');
  write('Content/L.umap', 'map');
  write('docs/standards/程序制作标准.md', '# Code');
  write('notes.md', '\uFEFF人工\r\n');
  write('.gitignore', 'Saved/\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return { cwd, dir, write, read, git };
}
