import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';

test('release ships new code from the working tree without local data', {
  skip: process.platform !== 'win32',
}, t => {
  const checkout = mkdtempSync(join(tmpdir(), 'qb release '));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const source = resolve(import.meta.dirname, '..');
  for (const path of [
    '.gitattributes', '.gitignore', 'LICENSE', 'README.md', 'README.en.md', 'package.json', 'package-lock.json',
    'QuestBoardForAgent.md', 'QuestBoardForProducer.md', 'Start-QuestBoard.cmd', 'agent.mjs', 'mcp.mjs',
    'src', 'lab', 'dispatch', 'docs', 'public', 'examples', 'runners', 'sample', 'scripts',
  ]) cpSync(join(source, path), join(checkout, path), { recursive: true });

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const run = (exe, ...args) => execFileSync(exe, args, {
    cwd: checkout, env, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
  }).trim();
  const release = () => run('powershell.exe', '-NoProfile', '-File', 'scripts/Release.ps1');
  run('git', 'init', '-q');
  run('git', 'add', '--', 'README.md', 'scripts/Release.ps1');
  appendFileSync(join(checkout, 'README.md'), '\nWorking copy\n');
  const excluded = [
    '.questboard-preview', '.questboard-backups/old/program/src/old.mjs', '.qb-update-preview/update.zip', '.env', '.npmrc', 'data/questboard.sqlite', 'data-preview/runners.json',
    'promo/demo.md', 'promo-video/src/clip.mjs', 'node_modules/example/index.mjs', 'private.md',
    'test-results/shot.png', 'dispatch/debug.local.mjs', 'src/.hidden.mjs', 'public/builders.json',
  ];
  for (const path of [...excluded, 'dispatch/added.mjs']) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), '// fixture');
  }
  const zip = release();
  assert.equal(basename(zip), 'QuestBoard-v' + JSON.parse(readFileSync(join(source, 'package.json'))).version + '.zip');
  const hash = createHash('sha256').update(readFileSync(zip)).digest('hex').toUpperCase();
  assert.equal(readFileSync(zip + '.sha256', 'ascii').trim(), hash + '  ' + basename(zip));
  run('powershell.exe', '-NoProfile', '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    "[IO.Compression.ZipFile]::ExtractToDirectory((Get-Item dist/*/*.zip).FullName, (Join-Path $PWD 'unpacked'))");
  const unpacked = join(checkout, 'unpacked', 'QuestBoard');
  for (const path of [
    'README.md', 'QuestBoardForProducer.md', 'scripts/ue-client.py', 'dispatch/main-build.mjs',
    'dispatch/added.mjs', 'dispatch/scheduling.mjs', 'dispatch/ue-ports.mjs', 'dispatch/sync.test.mjs',
    'src/server.mjs', 'src/service.mjs', 'src/update.mjs', 'src/update-host.mjs', 'src/update-release.mjs', 'public/update.js',
    'src/chat.mjs', 'src/chat-history.mjs', 'src/chat-context.mjs', 'src/chat-tools.mjs',
    'public/chat.js', 'public/chat-view.js', 'public/chat-input.js', 'public/chat.css', 'public/button-help.js',
    'runners/bridge-stdio.mjs', 'public/index.html', 'sample/gate.webp', 'lab/providers/codex.mjs',
  ]) assert.deepEqual(readFileSync(join(unpacked, path)), readFileSync(join(checkout, path)), path);
  for (const path of excluded) assert.equal(existsSync(join(unpacked, path)), false, path);

  rmSync(join(checkout, 'scripts/ue-client.py'));
  assert.throws(release, /Missing release file: scripts\/ue-client\.py/);
});
