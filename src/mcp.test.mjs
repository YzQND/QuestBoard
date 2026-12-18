import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer as http } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Store } from './store.mjs';
import { createServer } from './http.mjs';
import { Center } from '../dispatch/center.mjs';

const script = fileURLToPath(new URL('../mcp.mjs', import.meta.url));
const actor = '外部 Agent';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const images = [{ name: 'a.png', data: Buffer.from(png, 'base64'), mime: 'image/png' }];
const protocol = '2026-07-28';
const _meta = { 'io.modelcontextprotocol/protocolVersion': protocol, 'io.modelcontextprotocol/clientCapabilities': {} };
const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } };

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

async function fixture(t, named = false) {
  let now = Date.now();
  const store = new Store(':memory:', () => now);
  t.after(() => store.close());
  const { id: project } = store.createProject({ name: 'Game' });
  const center = named ? new Center(store, undefined, undefined,
    new Map([['mcp.art', 'Art Agent'], ['mcp.code', 'Code Agent']])) : null;
  const port = await listen(t, createServer(store, center));
  const add = extra => store.create({ project, title: 'River', description: 'Paint ripples', ...extra });
  return { store, project, add, port, advance: ms => { now += ms; } };
}

// Exercise the real stdio boundary. Both the release and preview use this ephemeral server.
function client(t, port, ...extra) {
  const env = { ...process.env, QUESTBOARD_NEXT_PORT: String(port), QUESTBOARD_PORT: String(port),
    QUESTBOARD_URL: 'http://127.0.0.1:' + port + '/', QUESTBOARD_TOKEN: 'ignored-secret' };
  const child = spawn(process.execPath, [script, '--project', '1', '--actor', actor, ...extra],
    { env, windowsHide: true });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '', seq = 0;
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  t.after(async () => {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert.equal(stderr, '');
  });
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const rpc = async (method, params = {}) => {
    const id = String(++seq);
    send({ method, params, id });
    const { value } = await lines.next();
    assert.ok(value, stderr);
    assert.doesNotMatch(value, /"token"|[a-f0-9]{48}|ignored-secret|private-data/);
    const data = JSON.parse(value);
    assert.equal(data.jsonrpc, '2.0');
    assert.equal(data.id, id);
    return data;
  };
  const call = async (name, args) => {
    const { result, error } = await rpc('tools/call', { name: 'questboard_' + name, arguments: args, _meta });
    assert.ifError(error);
    assert.equal(result.resultType, 'complete');
    return result;
  };
  const value = async (name, args) => {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const denied = async (name, args) => assert.equal((await call(name, args)).isError, true);
  return { rpc, send, call, value, denied };
}

test('discovers both MCP generations and limits tools, arguments and notification effects', async t => {
  const { port, store, add } = await fixture(t);
  const { id: ticket, revision } = add();
  const { rpc, send, denied } = client(t, port);
  assert.equal((await rpc('tools/list')).error.code, -32602);
  const meta = { ..._meta, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' };
  assert.equal((await rpc('server/discover', { _meta: meta })).error.code, -32022);
  assert.deepEqual((await rpc('server/discover', { _meta })).result.supportedVersions, [protocol]);
  const registered = (await rpc('tools/list', { _meta })).result.tools;
  assert.deepEqual(registered.map(x => x.name),
    ['list', 'read', 'image', 'claim', 'heartbeat', 'progress', 'submit', 'release'].map(x => 'questboard_' + x));
  assert.ok(registered.every(x => x.inputSchema.additionalProperties === false));
  assert.equal((await rpc('initialize', params)).result.protocolVersion, params.protocolVersion);
  send({ method: 'notifications/initialized' });
  assert.deepEqual((await rpc('ping')).result, {});
  assert.deepEqual((await rpc('tools/list')).result.tools, registered);
  send({ method: 'tools/call', params: { name: 'questboard_claim', arguments: { ticket, revision } } });
  assert.equal((await rpc('tools/call', { name: 'questboard_accept' })).error.code, -32602);
  for (const arg of [{ ticket }, { ticket, revision, actor }, { ticket, revision, project: 2 },
    { ticket, revision, provider: 'codex' }, { ticket, revision, token: 'ignored-secret' },
    { ticket: '../projects', revision }, { ticket, revision: null }]) await denied('claim', arg);
  const listing = (await rpc('tools/call', { name: 'questboard_list' })).result;
  assert.equal(JSON.parse(listing.content[0].text).tickets[0].ticket, ticket);
  assert.equal(store.get(ticket).status, 'open');
});

test('reads scoped images and history, keeps lease private, renews and submits only for review', async t => {
  const { port, store, add, advance } = await fixture(t);
  const { id: ticket } = add({ images, provider: 'mcp' });
  store.control(q => q.saveEngine(1, 'Godot 4'));
  for (let n = 0; n < 10; n++) store.action(ticket, 'comment', { actor, text: String(n) });
  const row = store.action(ticket, 'comment', { actor, images });
  const other = add({ images, title: 'private-data' });
  const { call, value, denied } = client(t, port, '--ticket', String(ticket));
  assert.equal((await value('list')).tickets.length, 1);
  const info = await value('read', { ticket });
  assert.equal(info.engineProfile, 'godot');
  assert.equal(info.events.length, 8);
  const earlier = await value('read', { ticket, before: info.before });
  assert.equal(earlier.events.at(-1).id < info.before, true);
  assert.equal(earlier.before, null);
  for (const { id: image } of [...row.images, ...row.events.at(-1).images]) {
    const result = await call('image', { ticket, image });
    assert.deepEqual(result.content[0], { type: 'image', data: png, mimeType: 'image/png' });
  }
  await denied('read', { ticket: other.id });
  await denied('image', { ticket, image: other.images[0].id });
  await denied('claim', { ticket, revision: 1 });
  const claim = await value('claim', { ticket, revision: info.revision });
  assert.equal(claim.status, 'active');
  assert.equal(store.get(ticket).agent, actor);
  const second = client(t, port);
  await second.denied('read', { ticket });
  await second.denied('release', { ticket });
  advance(10000);
  const beat = await value('heartbeat', { ticket });
  assert.equal(beat.leaseUntil, claim.leaseUntil + 10000);
  advance(5000);
  const progress = await value('progress', { ticket, text: 'Implemented' });
  assert.equal(progress.leaseUntil, beat.leaseUntil + 5000);
  assert.equal((await value('read', { ticket })).events.at(-1).text, 'Implemented');
  await denied('submit', { ticket, text: 'Done' });
  const submitted = await value('submit', { ticket, text: 'Done', verification: 'Passed' });
  assert.equal(submitted.status, 'review');
  assert.equal(store.get(ticket).verification, 'Passed');
  await denied('release', { ticket });
});

test('MCP respects named queues, unmanaged tickets, project scope and pending dispatch', async t => {
  const { port, add, store } = await fixture(t, true);
  const named = add({ provider: 'mcp.art' });
  const unassigned = add();
  const queued = add({ title: 'private-data' });
  const managed = add({ title: 'private-data' });
  store.control((q, tx) => {
    q.versions.configure(1, '', true);
    const config = { kind: 'once', provider: 'codex', cwd: '', model: '', ue: false, paths: [], isolated: true };
    q.enqueue(queued, config, tx.now);
    q.enqueue(managed, config, tx.now);
    const job = q.current().find(j => j.ticket === managed.id);
    tx.take(job);
    tx.finish(job, 'Ready', 'Checked');
    q.update(job, 'review', 'Review', tx.now);
  });
  const returned = store.action(managed.id, 'reopen', { actor, text: 'Please revise' });
  assert.equal(returned.manualBlocked, true);
  assert.equal(returned.dispatchStatus, null);
  const others = ['codex', 'mcp.code', 'mcp'].map(provider => add({ provider, title: 'private-data' }));
  others.push(queued, returned, add({ project: store.createProject({ name: 'Other' }).id, title: 'private-data' }));
  const { value, denied } = client(t, port, '--provider', 'mcp.art');
  assert.deepEqual((await value('list')).tickets.map(x => x.ticket), [named.id, unassigned.id]);
  for (const row of others) {
    await denied('read', { ticket: row.id });
    await denied('claim', { ticket: row.id, revision: row.revision });
  }
  await client(t, port).denied('claim', { ticket: named.id, revision: named.revision });
  await client(t, port, '--provider', 'mcp.unknown').denied('claim', { ticket: unassigned.id, revision: 1 });
  for (const { id: ticket, revision } of [named, unassigned]) {
    await value('claim', { ticket, revision });
    assert.equal((await value('release', { ticket, text: 'Waiting for art' })).status, 'open');
    assert.equal(store.get(ticket).events.at(-1).text, 'Waiting for art');
    await denied('heartbeat', { ticket });
  }
});

test('manual claims respect the linked workspace lock, then proceed after release', async t => {
  const { port, store, add } = await fixture(t);
  store.control(q => q.save(1, { cwd: import.meta.dirname, provider: 'codex', model: '', mode: 'manual',
    engine: 'generic' }));
  const occupied = store.action(add().id, 'claim', { actor: 'Developer' });
  const { id: ticket, revision } = add();
  const { value, denied } = client(t, port);
  await denied('claim', { ticket, revision });
  assert.equal(store.get(ticket).status, 'open');
  store.action(occupied.id, 'release', { actor: 'Developer', token: occupied.token });
  assert.equal((await value('claim', { ticket, revision })).status, 'active');
});

test('expired leases cannot operate on a later claim by the same actor', async t => {
  const { port, add, store, advance } = await fixture(t);
  const { id: ticket, revision } = add();
  const { value, denied } = client(t, port);
  await value('claim', { ticket, revision });
  advance(3600001);
  const newer = store.action(ticket, 'claim', { actor });
  await denied('read', { ticket });
  await denied('submit', { ticket, text: 'Old work', verification: 'Old' });
  assert.equal(store.get(ticket).revision, newer.revision);
});

test('rejects invalid startup scopes and never follows board redirects or echoes HTTP errors', async t => {
  for (const extra of [[], ['--project', '1', '--actor', 'a', '--provider', 'codex'],
    ['--project', '0', '--actor', 'a'], ['--project', '1', '--actor', 'a', '--ticket', '../projects']]) {
    await assert.rejects(promisify(execFile)(process.execPath, [script, ...extra]), e => e.code === 1 && !e.stdout);
  }
  const urls = [];
  const port = await listen(t, http((req, res) => {
    urls.push(req.url);
    res.writeHead(302, { Location: '/api/center' }).end('private-data');
  }));
  await client(t, port).denied('list');
  assert.deepEqual(urls, ['/api/providers']);
});
