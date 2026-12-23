import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { toolBridge } from './bridge.mjs';

const read = { name: 'questboard_read', description: 'Read this ticket',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false } };

function relay(t, bridge, env = {}) {
  const child = spawn(bridge.command, bridge.args, {
    env: { ...process.env, ...bridge.env, ...env }, windowsHide: true,
  });
  const closed = once(child, 'close');
  let stderr = '', id = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    await bridge.close();
    if (child.exitCode === null) child.kill();
    await closed;
    assert.equal(stderr, '');
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  function send(msg) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }
  async function rpc(method, params = {}) {
    send({ method, params, id: ++id });
    const { value } = await lines.next();
    assert.ok(value, stderr);
    const message = JSON.parse(value);
    assert.equal(message.id, id);
    return message;
  }
  async function initialize() {
    assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
    send({ method: 'notifications/initialized' });
  }
  const call = (args = {}) => rpc('tools/call', { name: read.name, arguments: args });
  return { child, closed, initialize, rpc, call, send };
}

test('the managed stdio endpoint exposes just the current turn, even with concurrent sessions', { timeout: 15000 }, async t => {
  let active = false, calls = 0;
  const bridge = await toolBridge([{ ...read, token: 'hidden', call() {
    if (calls++) throw new Error('private/path');
    return { text: '设计', image: 'data:image/png;base64,AABB', token: 'hidden' };
  } }], () => active);
  const client = relay(t, bridge);
  const other = await toolBridge([{ ...read, call: () => ({ text: 'other' }) }]);
  const second = relay(t, other);
  assert.ok(!JSON.stringify(bridge.args).includes(bridge.env.QUESTBOARD_BRIDGE_KEY));
  const wrong = relay(t, bridge, { QUESTBOARD_BRIDGE_KEY: other.env.QUESTBOARD_BRIDGE_KEY });
  assert.deepEqual(await wrong.closed, [1, null]);
  await client.initialize();
  await second.initialize();
  assert.deepEqual((await client.rpc('tools/list')).result.tools, [read]);
  assert.equal((await client.call()).result.isError, true);
  active = true;
  assert.equal((await client.rpc('tools/call', { name: 'questboard_claim' })).error.code, -32602);
  assert.equal((await client.call({ ticket: 2 })).result.isError, true);
  assert.equal(calls, 0);
  assert.deepEqual((await client.call()).result.content, [
    { type: 'text', text: '设计' }, { type: 'image', mimeType: 'image/png', data: 'AABB' },
  ]);
  const failure = await client.call();
  assert.equal(failure.result.isError, true);
  assert.doesNotMatch(JSON.stringify(failure), /private|hidden/);
  await bridge.close();
  assert.deepEqual(await client.closed, [0, null]);
  assert.deepEqual(await relay(t, bridge).closed, [1, null]);
  assert.equal((await second.call()).result.content[0].text, 'other');
});

test('the managed MCP relay forwards the build slot action only for the current turn', async t => {
  let active = true;
  const actions = [];
  const slot = { name: 'questboard_build_slot', description: 'Project build slot', inputSchema: {
    type: 'object', properties: { action: { type: 'string', enum: ['acquire', 'release'] } },
    required: ['action'], additionalProperties: false,
  } };
  const bridge = await toolBridge([{ ...slot, call({ action }) { actions.push(action); return { text: 'ok' }; } }],
    () => active);
  const client = relay(t, bridge);
  await client.initialize();
  assert.deepEqual((await client.rpc('tools/list')).result.tools, [slot]);
  const request = args => client.rpc('tools/call', { name: slot.name, arguments: args });
  assert.equal((await request({})).result.isError, true);
  for (const action of ['acquire', 'release']) assert.equal((await request({ action })).result.content[0].text, 'ok');
  active = false;
  assert.equal((await request({ action: 'acquire' })).result.isError, true);
  assert.deepEqual(actions, ['acquire', 'release']);
});

test('the bridge supports escaped 512 KiB files and 8 MiB attachments and rejects oversized replies', { timeout: 15000 }, async t => {
  const data = Buffer.alloc(8 * 1024 * 1024).toString('base64');
  const text = '\t'.repeat(512 * 1024);
  const bridge = await toolBridge([{ ...read,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    call: ({ text: input }) => input === text ? { text: 'ok', image: 'data:image/webp;base64,' + data } :
      { text: 'x'.repeat(12 * 1024 * 1024 + 1) },
  }]);
  const client = relay(t, bridge);
  await client.initialize();
  assert.equal((await client.call()).result.isError, true);
  assert.equal((await client.call({ text })).result.content[1]?.data?.length, data.length);
  assert.equal((await client.call({ text: '' })).result.isError, true);
  client.child.stdin.end();
  assert.deepEqual(await client.closed, [0, null]);
});

test('closing the turn cancels pending tools and waits for them to stop before returning', { timeout: 10000 }, async t => {
  const start = Promise.withResolvers();
  let stopped = false;
  const bridge = await toolBridge([{ ...read, async call(_, signal) {
    start.resolve();
    await once(signal, 'abort');
    stopped = true;
    return { text: 'late' };
  } }]);
  const client = relay(t, bridge);
  await client.initialize();
  client.send({ method: 'tools/call', id: 2, params: { name: read.name } });
  await start.promise;
  await bridge.close();
  assert.equal(stopped, true);
  assert.deepEqual(await client.closed, [0, null]);
});

test('losing a relay cancels work and permits a fresh handshake in the same turn', { timeout: 10000 }, async t => {
  const start = Promise.withResolvers(), stopped = Promise.withResolvers();
  let attempts = 0;
  const bridge = await toolBridge([{ ...read, async call(_, signal) {
    if (!attempts++) {
      start.resolve();
      await once(signal, 'abort');
      stopped.resolve();
    }
    return { text: 'ok' };
  } }]);
  const first = relay(t, bridge);
  await first.initialize();
  first.send({ method: 'tools/call', id: 2, params: { name: read.name } });
  await start.promise;
  first.child.kill();
  await stopped.promise;
  const next = relay(t, bridge);
  await next.initialize();
  assert.equal((await next.call()).result.content[0].text, 'ok');
});
