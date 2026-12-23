import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runtime } from './runtime.mjs';
import { installReason, Updates } from './update.mjs';

test('local preview ignores the regular CLI address, port and database', t => {
  const root = mkdtempSync(join(tmpdir(), 'qb-preview-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const variables = { QUESTBOARD_DATA: 'existing-db', QUESTBOARD_PORT: '4317', QUESTBOARD_URL: 'http://localhost:4317' };
  writeFileSync(join(root, '.questboard-preview'), '');
  const preview = runtime(root, variables);
  assert.equal(preview.preview, true);
  assert.equal(preview.dir, join(root, 'data-preview'));
  assert.equal(preview.port, 4327);
  assert.equal(preview.url, 'http://127.0.0.1:4327');
  assert.equal(preview.guide, join(root, 'QuestBoardForAgent.md'));
  assert.equal(preview.endpoint, preview.url);
  assert.throws(() => runtime(root, { ...variables, QUESTBOARD_NEXT_PORT: '4317' }), /冲突/);
  assert.equal(runtime(root, { ...variables, QUESTBOARD_NEXT_PORT: '5217' }).endpoint, 'http://127.0.0.1:5217');
});

test('a fresh installation uses its own directory and the CLI follows a custom port', () => {
  const root = resolve('sandbox', 'My Board');
  const regular = runtime(root, {});
  assert.equal(regular.preview, false);
  assert.equal(regular.dir, join(root, 'data'));
  assert.equal(regular.guide, join(root, 'QuestBoardForAgent.md'));
  assert.equal(regular.endpoint, 'http://127.0.0.1:4317');
  assert.equal(runtime(root, { QUESTBOARD_PORT: '5217' }).endpoint, 'http://127.0.0.1:5217');
  const custom = runtime(root, { QUESTBOARD_PORT: '5217', QUESTBOARD_URL: 'http://localhost:5217', QUESTBOARD_DATA: 'other-db' });
  assert.equal(custom.dir, resolve('other-db'));
  assert.equal(custom.port, 5217);
  assert.equal(custom.endpoint, 'http://localhost:5217');
  assert.throws(() => runtime(root, { QUESTBOARD_PORT: '0' }), /无效/);
});

test('preview and Git copies cannot install, and updates leave data outside replaced folders', async t => {
  const base = mkdtempSync(join(tmpdir(), 'qb-install-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const preview = { dir: base, preview: true };
  const updates = new Updates(preview);
  assert.equal(updates.status().auto, false);
  assert.equal(updates.status().reason, 'preview');
  await assert.rejects(updates.prepare('1.3.0'), { status: 409 });
  await updates.command('settings', { auto: true });
  assert.equal(new Updates(preview).status().auto, true);
  if (process.platform === 'win32') {
    assert.equal(installReason({ dir: base }, base), 'data');
    for (const path of ['src', '.questboard-backups', 'data']) {
      const dir = join(base, path);
      mkdirSync(dir);
      assert.equal(installReason({ dir }, base), path === 'data' ? '' : 'data');
    }
  }
  writeFileSync(join(base, '.git'), 'gitdir: elsewhere');
  assert.equal(installReason({ dir: base }, base), 'git');
});
