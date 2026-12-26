import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';

// Only the model is simulated. The scheduler, read tool, SQLite store, file
// grants, and local commits all run against the same isolated working tree.
test('concurrent deliveries retain ownership across UE release and rejected review attempts', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'qb-delivery-'));
  const cache = mkdtempSync(join(tmpdir(), 'qb-cache-'));
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  const read = file => readFileSync(join(cwd, file), 'utf8');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const store = new Store(':memory:');
  const project = store.createProject({ name: '交付测试' }).id;
  const turns = new Map();
  let sequence = 0;
  const driver = {
    name: 'Stub', phases: true, resume: true,
    async create({ tools }) {
      const output = Promise.withResolvers();
      function connect({ id = 'session-' + ++sequence, permissions }) {
        return {
          id,
          async run() {
            const reader = tools.find(tool => tool.name === 'questboard_read');
            const { ticket, grant } = JSON.parse((await reader.call({})).text);
            turns.set(ticket, { id, grant, permissions, send: answer => {
              turns.delete(ticket);
              output.resolve({ status: 'completed', answer: JSON.stringify(answer) });
            } });
            return output.promise;
          },
        };
      }
      return { open: connect, resume: connect, async close() {} };
    },
  };
  const center = new Center(store, new Map([['stub', driver]]));
  center.start();
  t.after(async () => {
    await center.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'QuestBoard Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  for (const dir of ['Engine', 'UI']) mkdirSync(join(cwd, dir));
  for (const file of ['Engine/a', 'UI/b', 'UI/local', 'manual']) write(file, 'base');
  git('add', '.');
  git('commit', '-qm', 'base');
  write('manual', 'user staged');
  git('add', 'manual');
  write('manual', 'user unstaged');
  write('UI/local', 'pre-existing changes');

  const command = (action, body = {}) => center.command('/api/center/' + action, { project, ...body });
  const state = () => center.snapshot(project);
  const job = ticket => state().jobs.find(j => j.ticket === ticket);
  const wait = async (ticket, ready) => {
    const until = Date.now() + 30000;
    while (!ready()) {
      const current = job(ticket);
      if (current.status === 'held' || current.status === 'failed' || Date.now() > until) {
        assert.fail(`#${ticket} ${current.status} ${current.reason}`);
      }
      await delay(5);
    }
    return turns.get(ticket);
  };
  const phase = ticket => wait(ticket, () => turns.has(ticket));
  const request = (dir, ue) => ({ status: 'resources', paths: [dir], ue, exclusive: false, reason: '专项验证' });
  const review = (...files) => ({ status: 'review', result: '完成', verification: '验证通过', files });
  const config = { provider: 'stub', mode: 'hybrid', cwd, network: true, gitCommit: true };
  await assert.rejects(command('settings', { ...config, channelRoots: cwd }), /工程外/);
  await command('settings', { ...config, channelRoots: cache });
  async function enqueue(title) {
    const { id, revision } = store.create({ project, title, description: '隔离测试' });
    await command('dispatch', { ticket: id, revision, dynamic: true, kind: 'auto' });
    return id;
  }
  const a = await enqueue('引擎'), b = await enqueue('界面');
  await command('start');
  assert.deepEqual((await phase(a)).permissions, { network: true, writableRoots: [] });
  (await phase(a)).send(request('Engine', true));
  (await phase(b)).send(request('UI', false));
  const first = await phase(a);
  const second = await phase(b);
  assert.deepEqual(first.permissions, { network: true, writableRoots: [cache] });
  assert.deepEqual(second.permissions, { network: true, writableRoots: [] });
  assert.equal(state().active, 2);
  assert.equal(state().ueActive, 1);
  assert.deepEqual(second.grant.git.protected, ['UI/local']);
  write('Engine/a', 'first change');
  write('UI/b', 'unfinished');
  first.send(request('Engine', false));
  const resumed = await phase(a);
  assert.equal(resumed.id, first.id);
  assert.deepEqual(resumed.permissions, { network: true, writableRoots: [] });
  assert.equal(state().ueActive, 0);
  assert.deepEqual(resumed.grant.git.pending, ['Engine/a']);
  assert.deepEqual(resumed.grant.git.protected, []);
  resumed.send(review('Engine/a'));
  await wait(a, () => job(a).status === 'review');
  const firstCommit = git('rev-parse', 'HEAD');
  assert.ok(store.get(a).result.includes(firstCommit));
  assert.equal(git('show', '--format=', '--name-only', firstCommit), 'Engine/a');
  assert.equal(git('show', 'HEAD:UI/b'), 'base');
  assert.equal(read('UI/b'), 'unfinished');
  assert.equal(git('show', ':manual'), 'user staged');
  assert.equal(git('show', 'HEAD:manual'), 'base');

  for (const [forbidden, reason] of [['Engine/a', /授权/], ['UI/local', /授权前/]]) {
    const current = await phase(b);
    assert.equal(current.id, second.id);
    current.send(review('UI/b', forbidden));
    await wait(b, () => job(b).status === 'held');
    assert.match(job(b).reason, reason);
    assert.deepEqual(job(b).paths, ['UI']);
    assert.equal(store.get(b).status, 'active');
    assert.equal(git('rev-parse', 'HEAD'), firstCommit);
    await command('jobs/' + job(b).id + '/resume');
  }
  const corrected = await phase(b);
  assert.equal(corrected.id, second.id);
  write('UI/b', 'finished');
  corrected.send(review('UI/b'));
  await wait(b, () => job(b).status === 'review');
  const secondCommit = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', 'HEAD^'), firstCommit);
  assert.equal(git('show', '--format=', '--name-only', secondCommit), 'UI/b');
  assert.equal(git('show', 'HEAD:UI/b'), 'finished');
  assert.ok(store.get(b).result.includes(secondCommit));
  assert.equal(store.get(b).verification, '验证通过');
  assert.equal(git('show', ':manual'), 'user staged');
  assert.equal(read('manual'), 'user unstaged');

  const c = await enqueue('跨阶段提交'), d = await enqueue('后续改动');
  (await phase(c)).send(request('Engine', true));
  const writing = await phase(c);
  write('Engine/a', 'pending change');
  (await phase(d)).send(request('Engine/a', false));
  await wait(d, () => job(d).request);
  writing.send(request('Engine/a', false));
  const again = await phase(c);
  assert.deepEqual(again.grant.git.pending, ['Engine/a']);
  assert.deepEqual(job(d).waitingFor, [c]);
  again.send(review('Engine/a'));
  const next = await phase(d);
  assert.deepEqual(next.grant.git.protected, []);
  assert.equal(git('show', 'HEAD:Engine/a'), 'pending change');
  next.send(review());
  await wait(d, () => job(d).status === 'review');
  assert.equal(read('UI/local'), 'pre-existing changes');
  assert.equal(state().active, 0);
});
