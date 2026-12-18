import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { probe } from './probe.mjs';
import { simulation } from './providers/simulated.mjs';
import { newChatLink, sessionLink, subscription } from './providers/codex.mjs';

test('the full probe uses a new connection, distinct folders and isolated tickets', async () => {
  const create = simulation();
  const roots = [], dirs = new Set();
  let closed = 0;
  const report = await probe(async options => {
    roots.push(options.cwd);
    const provider = await create(options);
    return {
      ...provider,
      open({ cwd, ...params }) {
        assert.ok(existsSync(cwd));
        dirs.add(cwd);
        return provider.open({ cwd, ...params });
      },
      close() { closed++; },
    };
  }, { waitMs: 1 });
  assert.equal(closed, 2);
  assert.equal(roots.length, 2);
  assert.equal(dirs.size, 3);
  assert.equal(existsSync(roots[0]), false);
  assert.equal(report.peak, 3);
  assert.equal(report.editorPeak, 1);
  assert.equal(report.tasks.filter(t => t.status === 'done').length, 3);
  assert.ok(report.checks.every(c => c.status === 'pass'));
  assert.doesNotMatch(JSON.stringify(report), /"token"|"cwd"|"threadId"/);
});

test('a stateless model API needs no native thread controls or local paths', async () => {
  const report = await probe(() => ({
    name: 'echo', info: 'local fixture', close() {},
    open: () => ({
      id: randomUUID(),
      async run(prompt, emit) {
        emit('start', 'start');
        await setImmediate();
        return { status: 'completed', answer: prompt.match(/QB-\w+/)[0] };
      },
    }),
  }));
  assert.equal(report.tasks.filter(t => t.status === 'done').length, 3);
  assert.equal(report.checks.filter(c => c.status === 'unknown').length, 3);
  assert.ok(!report.checks.some(c => c.status === 'fail'));
});

test('an accepted but ineffective steering request must not pass or submit', async () => {
  const create = simulation();
  const report = await probe(async () => {
    const driver = await create();
    return { ...driver, open: params => ({ ...driver.open(params), async steer() {} }) };
  }, { waitMs: 1 });
  assert.equal(report.tasks[0].status, 'failed');
  assert.ok(!report.tasks[0].events.some(e => e.kind === 'result'));
  assert.equal(report.tasks[2].status, 'done');
  assert.ok(report.checks.some(c => c.status === 'fail'));
});

test('real adapters require explicit live opt-in and unknown providers never fall back', () => {
  for (const args of [['--provider', 'codex'], ['--live'], ['--provider', 'missing', '--live']]) {
    const child = spawnSync(process.execPath, ['lab/cli.mjs', ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /--live/);
  }
});

test('Codex refuses unknown quota state, alternative routes and API-key authentication', () => {
  const input = { account: { type: 'chatgpt' }, config: {}, limits: { ordinaryUsageAllowed: true } };
  assert.match(subscription(input), /可用/);
  for (const overrides of [
    { account: null }, { account: { type: 'apiKey' } }, { config: { model_provider: 'other' } },
    { config: { openai_base_url: 'https://example.invalid' } },
    { limits: { ordinaryUsageAllowed: false } }, { limits: { ordinaryUsageAllowed: null } },
  ]) assert.throws(() => subscription({ ...input, ...overrides }));
});

test('Codex desktop links preserve Windows paths and correctly encode entire draft', () => {
  const cwd = win32.join('X:', win32.sep, 'Example', 'QA & 中文');
  const prompt = '需求 #41\n请验证 & +';
  const link = new URL(newChatLink(cwd, prompt));
  assert.equal(link.host, 'new');
  assert.deepEqual(Object.fromEntries(link.searchParams), { path: cwd, prompt });
  assert.equal(sessionLink('id'), 'codex://threads/id');
});
