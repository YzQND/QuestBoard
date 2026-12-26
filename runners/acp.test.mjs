import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { modelFailure } from './acp-errors.mjs';
import { acpAdapter, acpDriver } from './acp.mjs';

const config = { name: 'Local ACP', command: process.execPath };
const fixture = scenario => [fileURLToPath(import.meta.url), '--fake-acp', scenario];
const id = 'agent-session-81';
const record = { text: 'current ticket only' };
const refName = 'Doc #1 %.md';
const read = input => {
  const lines = createInterface({ input })[Symbol.asyncIterator]();
  return async () => JSON.parse((await lines.next()).value);
};
const write = (output, message) => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

// Run the test file itself as a local ACP agent. No provider, network account
// or persistent settings are needed. Exercise the actual MCP stdio relay.
async function agent(scenario) {
  const receive = read(process.stdin);
  const send = msg => write(process.stdout, msg);
  const reply = (req, result) => send({ id: req.id, result });
  const options = [
    { kind: 'allow_always', optionId: 'all', name: 'Remember' },
    { kind: 'allow_once', optionId: 'once', name: 'Once' },
    { kind: 'reject_once', optionId: 'no', name: 'Reject' },
  ];
  const no = { outcome: 'cancelled' };
  const yes = { outcome: 'selected', optionId: 'once' };
  let sequence = 10;
  async function ask(toolCall, override) {
    const number = ++sequence;
    send({ id: number, method: 'session/request_permission', params: {
      sessionId: id, options, toolCall: { toolCallId: 'action-' + number, ...toolCall }, ...override,
    } });
    const result = await receive();
    assert.equal(result.id, number);
    return result.result.outcome;
  }
  // Native agy requests permission for the MCP invocation before calling it.
  const invoke = (ToolName, ServerName = 'questboard') => ({
    sessionUpdate: 'tool_call', name: 'call_mcp_tool', args: {}, status: 'pending', kind: 'execute',
    title: 'MCP Tool ' + ToolName, rawInput: { Arguments: {}, ServerName, ToolName },
  });
  const readTicket = invoke('questboard_read');
  const readGuide = invoke('questboard_guide');
  const path = join(process.cwd(), 'result.txt');
  const edit = { kind: 'edit', locations: [{ path }] };
  const hello = await receive();
  const port = scenario === 'recover' ? '4031' : scenario === 'load' ? '4032' : undefined;
  assert.equal(process.env.MCP_NATIVE_PORT, port);
  assert.equal(process.env.QB_MCP_PORT, port);
  assert.equal(hello.method, 'initialize');
  assert.equal(hello.params.protocolVersion, 1);
  assert.deepEqual(hello.params.clientCapabilities, {});
  const chat = ['chat', 'pure', 'chat-load', 'unbound', 'chat-main', 'chat-denied'].includes(scenario);
  const directories = scenario.startsWith('roots-') || chat;
  const capabilities = { loadSession: scenario !== 'no-load' };
  if (directories) capabilities.sessionCapabilities = { additionalDirectories: {} };
  reply(hello, { protocolVersion: scenario === 'v2' ? 2 : 1, agentCapabilities: capabilities });
  if (['v2', 'no-load'].includes(scenario)) return;
  const start = await receive();
  const load = (['offline', 'recover'].includes(scenario) && start.method === 'session/load') || ['load', 'mismatch', 'roots-load', 'roots-cleared', 'chat-load'].includes(scenario);
  assert.equal(start.method, load ? 'session/load' : 'session/new');
  assert.equal(start.params.sessionId, load ? id : undefined);
  assert.equal(start.params.cwd, process.cwd());
  const attachments = join(process.cwd(), 'uploads');
  if (scenario === 'chat') assert.deepEqual(start.params.additionalDirectories, [attachments]);
  if (chat && scenario !== 'chat') assert.deepEqual(start.params.additionalDirectories, []);
  const chatPrompt = [
    { type: 'text', text: 'design' },
    { type: 'image', mimeType: 'image/png', data: 'AQ==' },
    ...(scenario === 'chat' ? [{ type: 'resource_link', uri: pathToFileURL(join(attachments, refName)).href, name: refName }] : []),
  ];
  assert.equal(start.params.mcpServers.length, 1);
  if (directories) assert.ok(Array.isArray(start.params.additionalDirectories));
  else assert.equal(start.params.additionalDirectories, undefined);
  const [server] = start.params.mcpServers;
  assert.equal(server.name, 'questboard');
  assert.equal(server.command, process.execPath);
  if (scenario === 'error') return send({ id: start.id, error: { code: -32000, message: 'secret', data: server } });
  if (scenario === 'mismatch') return reply(start, { sessionId: 'wrong-id' });
  if (scenario === 'extra') return reply(start, { sessionId: id, additionalDirectories: [tmpdir()] });
  if (scenario === 'roots-broader') return reply(start, { sessionId: id, additionalDirectories: [
    ...start.params.additionalDirectories, tmpdir(),
  ] });
  if (scenario === 'startup') {
    const marker = join(process.cwd(), 'retry.marker');
    try {
      await writeFile(marker, '', { flag: 'wx' });
      process.stderr.write('private TLS handshake timeout', () => process.exit(1));
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      await rm(marker);
    }
  }
  if (scenario === 'broken') {
    reply(start, { sessionId: id });
    assert.equal((await receive()).method, 'session/prompt');
    process.stderr.write('private ECONNRESET\n', () => process.exit(1));
    return;
  }
  if (scenario === 'exit') return process.exit(7);
  const child = spawn(server.command, server.args, {
    windowsHide: true, env: { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) },
  });
  const response = read(child.stdout);
  const mcp = async (id, method, params) => {
    write(child.stdin, { id, method, params });
    return (await response()).result;
  };
  const ticket = key => mcp(key, 'tools/call', { name: 'questboard_read', arguments: {} });
  const chunk = (text, sessionId = id, sessionUpdate = 'agent_message_chunk') => send({
    method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
  });
  try {
    const init = await mcp(1, 'initialize', { protocolVersion: '2025-11-25' });
    write(child.stdin, { method: 'notifications/initialized' });
    if (chat) assert.equal(init.instructions, scenario === 'chat' ? 'Design only' : '');
    else assert.equal((await ticket(2)).isError, true);
    assert.deepEqual(await ask(edit), no);
    assert.deepEqual(await ask(readTicket), no);
    if (load) chunk('history must not count');
    const session = load ? {} : { sessionId: id };
    if (directories) session.additionalDirectories = start.params.additionalDirectories;
    reply(start, session);
    if (chat) {
      const protectedMain = scenario !== 'unbound' && scenario !== 'chat-main';
      assert.equal(process.argv.includes('--sandbox'), protectedMain);
      assert.ok(!process.argv.includes('--include-default-customizations=false'));
      if (protectedMain) {
        const mode = await receive();
        assert.equal(mode.method, 'session/set_mode');
        assert.equal(mode.params.modeId, 'default');
        reply(mode, {});
      }
      if (scenario === 'chat') {
        const model = await receive();
        assert.equal(model.method, 'session/set_model');
        assert.equal(model.params.modelId, 'sample-model');
        reply(model, {});
      }
      const request = await receive();
      assert.deepEqual(request.params.prompt, chatPrompt);
      if (scenario === 'chat-denied') {
        assert.deepEqual(await ask(edit), no);
        return reply(request, { stopReason: 'end_turn' });
      }
      // Reproduce both failed native reads and the subsequent PowerShell
      // search. Their locations may be outside a protected chat's scratch.
      for (const file of ['Air.hlsl', 'style_bible.json', 'QuestBoardForProducer.md']) {
        const target = join(tmpdir(), 'project', file);
        assert.deepEqual(await ask({ name: 'read_file', kind: 'read', locations: [{ path: target }],
          rawInput: { AbsolutePath: target } }), yes);
      }
      assert.deepEqual(await ask({ name: 'run_command', kind: 'execute',
        rawInput: { CommandLine: 'Select-String -Path output.txt -Pattern sky' } }), yes);
      assert.deepEqual(await ask({ kind: 'fetch' }), scenario === 'pure' ? no : yes);
      assert.deepEqual(await ask({ kind: 'future_tool' }), yes);
      assert.deepEqual(await ask(edit), protectedMain ? no : yes);
      assert.deepEqual(await ask({ kind: 'edit', locations: [{ path: tmpdir() }] }), no);
      assert.deepEqual(await ask(readTicket), no);
      assert.deepEqual(await ask(invoke('list_tickets')), yes);
      assert.deepEqual(await ask(invoke('write_project_file', 'other')), yes);
      assert.deepEqual(await ask(invoke('write_project_file')), yes);
      const saved = await mcp(5, 'tools/call', { name: 'write_project_file', arguments: { path: 'docs/test.md' } });
      assert.equal(saved.content[0].text, 'docs/test.md');
      const list = await mcp(6, 'tools/call', { name: 'list_tickets', arguments: {} });
      assert.equal(list.content[0].text, 'tickets');
      chunk('visible');
      chunk('private', id, 'agent_thought_chunk');
      return reply(request, { stopReason: 'end_turn' });
    }
    const prompt = await receive();
    assert.equal(prompt.method, 'session/prompt');
    assert.equal(prompt.params.sessionId, id);
    assert.match(prompt.params.prompt[0].text, /questboard_read.*questboard_guide.*JSON/);
    if (['offline', 'auth', 'after-read', 'after-tool'].includes(scenario) || (scenario === 'recover' && !load)) {
      if (scenario === 'after-read') await ticket(3);
      if (scenario === 'after-tool') chunk('tool', id, 'tool_call');
      return send({ id: prompt.id, error: { code: -32000, message: 'secret ECONNRESET',
        data: { message: scenario === 'auth' ? 'unauthorized' : 'secret' } } });
    }
    if (scenario === 'cancel') {
      assert.deepEqual(await receive(), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: id } });
      assert.deepEqual(await ask(edit), no);
      assert.deepEqual(await ask(readTicket), no);
      assert.equal((await ticket(3)).isError, true);
      return reply(prompt, { stopReason: 'end_turn' }); // cancellation won the race
    }
    assert.deepEqual(await ask(edit), no); // ticket has not been read yet
    if (scenario === 'new' || scenario === 'load') {
      assert.deepEqual(await ask(readGuide), no); // this fixture exposes only questboard_read
      assert.deepEqual(await ask(invoke('questboard_read', 'other')), yes);
      assert.deepEqual(await ask(readTicket, { sessionId: 'different' }), no);
      assert.deepEqual(await ask(readTicket, { options: [options[0]] }), no);
      assert.deepEqual(await ask(readTicket, { options: [...options, { ...options[1], optionId: 'second' }] }), yes);
      for (const changes of [{ toolCallId: '' }, { status: 'completed' }])
        assert.deepEqual(await ask({ ...readTicket, ...changes }), no);
      assert.deepEqual(await ask(readTicket), yes);
      assert.deepEqual(await ask({ kind: 'read', locations: [{ path: tmpdir() }] }), yes);
      assert.deepEqual(await ask({ kind: 'execute' }), yes);
      assert.deepEqual(await ask(edit), no); // approval alone cannot mark a ticket as read
    }
    if (scenario === 'center') {
      assert.deepEqual(await ask(invoke('questboard_image')), no);
      assert.deepEqual(await ask(readGuide), yes);
      const guide = await mcp(4, 'tools/call', { name: 'questboard_guide', arguments: {} });
      assert.ok(guide.content[0].text.length > 0 && !guide.isError);
      assert.deepEqual(await ask(readTicket), yes);
      assert.deepEqual(await ask(edit), no);
      const item = JSON.parse((await ticket(3)).content[0].text);
      assert.equal(item.grant.network, false);
      assert.equal(item.grant.nativeTools, true);
      assert.equal(item.grant.cwd, process.cwd());
      const list = await mcp(5, 'tools/list', {});
      assert.ok(list.tools.every(t => ['questboard_read', 'questboard_guide', 'questboard_image'].includes(t.name)));
      assert.deepEqual(await ask(edit), yes);
      // Only the fake agent process performs this native file edit.
      await writeFile(path, item.title, { flag: 'wx' });
      assert.deepEqual(await ask({ kind: 'execute', locations: [{ path }] }), yes);
      // The agent runs its own verification command, outside the board protocol.
      const result = execFileSync(process.execPath,
        ['-e', "process.stdout.write(require('node:fs').readFileSync('result.txt'))"],
        { cwd: process.cwd(), encoding: 'utf8', windowsHide: true });
      chunk(JSON.stringify({ status: 'review', result, verification: 'Read back the native edit' }));
      return reply(prompt, { stopReason: 'end_turn' });
    }
    if (scenario === 'roots-cleared') assert.deepEqual(start.params.additionalDirectories, []);
    else if (scenario === 'grants' || directories) {
      const { grant } = JSON.parse((await ticket(3)).content[0].text);
      if (directories) assert.deepEqual(start.params.additionalDirectories, grant.writableRoots);
      assert.deepEqual(await ask({ kind: 'fetch' }), yes);
      const extra = join(grant.writableRoots[0], 'output.txt');
      assert.deepEqual(await ask({ kind: 'edit', locations: [{ path: extra }] }), yes);
      assert.deepEqual(await ask({ kind: 'edit', locations: [{ path: extra + '/../../escape' }] }), no);
      return reply(prompt, { stopReason: 'end_turn' });
    }
    assert.equal((await ticket(3)).content[0].text, record.text);
    for (const method of ['fs/read_text_file', 'fs/write_text_file', 'terminal/create', 'terminal/output', 'terminal/kill']) {
      send({ id: 8, method, params: { sessionId: id } });
      const denied = await receive();
      assert.equal(denied.id, 8);
      assert.equal(denied.error.code, -32601);
    }
    assert.deepEqual(await ask(edit), yes);
    assert.deepEqual(await ask({ kind: 'execute' }), yes);
    assert.deepEqual(await ask(edit, { sessionId: 'different' }), no);
    assert.deepEqual(await ask(edit, { options: [options[0]] }), no);
    assert.deepEqual(await ask(edit, { options: [{ ...options[0], optionId: 'once' }, options[1]] }), no);
    assert.deepEqual(await ask({ kind: 'fetch' }), no);
    for (const kind of ['switch_mode', 'unknown', 'other', undefined]) {
      assert.deepEqual(await ask({ kind }), yes);
    }
    for (const outside of [tmpdir(), process.cwd() + '-other', '../escape', null]) {
      assert.deepEqual(await ask({ kind: 'move', locations: [{ path }, { path: outside }] }), no);
    }
    // ACP may identify an earlier tool call without repeating its details.
    const announce = (toolCallId, kind, file) => send({ method: 'session/update', params: {
      sessionId: id, update: { sessionUpdate: 'tool_call', toolCallId, kind, locations: [{ path: file }] },
    } });
    announce('allowed', 'edit', path);
    assert.deepEqual(await ask({ toolCallId: 'allowed' }), yes);
    announce('denied', 'edit', tmpdir());
    assert.deepEqual(await ask({ toolCallId: 'denied' }), no);
    assert.deepEqual(await ask({ toolCallId: 'denied', locations: [] }), no);
    announce('changed', 'edit', tmpdir());
    assert.deepEqual(await ask({ toolCallId: 'changed', kind: 'other' }), no);
    if (!load) {
      chunk('planning');
      chunk('tool', id, 'tool_call');
    }
    chunk('final ');
    chunk('secret', 'different-session');
    chunk('private', id, 'agent_thought_chunk');
    chunk('answer');
    reply(prompt, { stopReason: scenario === 'truncated' ? 'max_tokens' : 'end_turn' });
  } finally { child.stdin.end(); }
}

// Windows can hold the working directory briefly while the stdio relay exits.
// Keep rmdir's empty-directory assertion and retry only transient locks.
async function removeEmptyDir(dir) {
  for (let retry = 0; ; retry++) {
    try { return await rmdir(dir); }
    catch (error) {
      if (error.code !== 'EBUSY' || retry >= 5) throw error;
      await delay(100);
    }
  }
}

async function setup(t, scenario, resume = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'questboard-acp-'));
  const adapter = acpAdapter({ ...config, args: fixture(scenario), resume });
  let calls = 0;
  const extra = ['grants', 'roots-new', 'roots-load', 'roots-broader'].includes(scenario)
    && await mkdtemp(join(tmpdir(), 'questboard-extra-'));
  const permissions = { network: !!extra, writableRoots: extra ? [extra] : [] };
  const mcpPort = scenario === 'recover' ? 4031 : scenario === 'load' ? 4032 : null;
  const driver = adapter.create({ cwd, mcpPort, fetched: () => calls > 0, tools: [{
    name: 'questboard_read', description: 'Read assignment', inputSchema: { type: 'object' },
    async call() { calls++; return extra ? { text: JSON.stringify({ grant: permissions }) } : record; },
  }] });
  t.after(async () => { await driver.close(); await removeEmptyDir(cwd); if (extra) await removeEmptyDir(extra); });
  const options = { cwd, readOnly: false, permissions };
  return { driver, options, calls: () => calls };
}

if (process.argv[2] === '--fake-acp') await agent(process.argv[3]);
else {
  test('Antigravity advertises native file references', () => {
    const adapter = acpAdapter({ command: join(tmpdir(), 'agy.exe') });
    assert.equal(adapter.chat.resourceLinks, true);
    assert.equal(adapter.chat.isolated, true);
    assert.equal(adapter.chatReadOnly, true);
    assert.equal(adapter.chatNativeWrite, true);
  });

  for (const scenario of ['chat', 'pure', 'chat-load', 'unbound', 'chat-main', 'chat-denied']) {
    test('Antigravity ' + scenario + ' uses native tools and scopes project edits to this turn', async t => {
      const cwd = await mkdtemp(join(tmpdir(), 'questboard-acp-chat-'));
      const chat = scenario === 'chat' ? { instructions: 'Design only', attachments: join(cwd, 'uploads') } : {};
      const tools = [{
        name: 'list_tickets', description: 'List tickets', inputSchema: { type: 'object' }, call: () => ({ text: 'tickets' }),
      }, {
        name: 'write_project_file', description: 'Save', inputSchema: { type: 'object' }, call: ({ path }) => ({ text: path }),
      }];
      const driver = acpDriver({ command: process.execPath, args: fixture(scenario), chat,
        model: scenario === 'chat' ? 'sample-model' : undefined }, cwd, tools, true);
      t.after(async () => { await driver.close(); await removeEmptyDir(cwd); });
      const options = { cwd, readOnly: !['unbound', 'chat-main'].includes(scenario),
        ...(scenario === 'pure' && { permissions: { network: false } }) };
      await assert.rejects(driver.open({ ...options, permissions: { writableRoots: [tmpdir()] } }), /授权/);
      const session = scenario === 'chat-load' ? await driver.resume({ ...options, id }) : await driver.open(options);
      const events = [];
      if (scenario === 'chat-denied') {
        assert.match((await session.run('design', () => {}, ['data:image/png;base64,AQ=='])).notice, /工具申请未获授权/);
        return;
      }
      const reply = await session.run('design', (kind, value) => events.push([kind, value]),
        ['data:image/png;base64,AQ=='], chat.attachments ? [join(chat.attachments, refName)] : []);
      assert.equal(reply.answer, 'visible');
      assert.deepEqual(events.slice(1), [['delta', 'visible']]);
    });
  }

  test('ACP recovers a dropped startup without requiring session support', async t => {
    const { driver, options } = await setup(t, 'startup');
    const session = await driver.open(options);
    assert.match(driver.info, /重连/);
    assert.equal((await session.run('assignment', () => {})).answer, 'final answer');
  });

  test('ACP does not replay ambiguous prompt disconnects or leak stderr', async t => {
    const { driver, options } = await setup(t, 'broken', true);
    const session = await driver.open(options);
    const events = [];
    await assert.rejects(session.run('assignment', k => events.push(k)), e =>
      e.safe && /连接提前关闭/.test(e.message) && !/private/.test(e.message));
    assert.deepEqual(events, ['start']);
  });

  test('ACP retries a transient prompt rejection on the same session with a fresh bridge', async t => {
    const { driver, options, calls } = await setup(t, 'recover', true);
    const session = await driver.open(options);
    const events = [];
    const result = await session.run('assignment', (k, m) => events.push(m));
    assert.equal(result.answer, 'final answer');
    assert.equal(calls(), 1);
    assert.equal(events.filter(m => m.includes('自动重试')).length, 1);
    assert.doesNotMatch(events.join(), /secret/);
  });

  test('ACP bounds retries and never exposes raw errors', { timeout: 20000 }, async t => {
    const { driver, options, calls } = await setup(t, 'offline', true);
    const session = await driver.open(options);
    const events = [];
    await assert.rejects(session.run('assignment', (k, m) => events.push(m)), e =>
      e.safe && /自动重试 2 次/.test(e.message) && !/secret/.test(e.message));
    assert.equal(events.filter(m => m.includes('自动重试')).length, 2);
    assert.equal(calls(), 0);
  });

  test('ACP can cancel a scheduled reconnect', async t => {
    const { driver, options } = await setup(t, 'offline', true);
    const session = await driver.open(options);
    const result = await session.run('assignment', kind => {
      if (kind === 'status') void session.interrupt();
    });
    assert.equal(result.status, 'interrupted');
  });

  for (const scenario of ['auth', 'after-read', 'after-tool']) {
    test('ACP never replays ' + scenario, async t => {
      const { driver, options, calls } = await setup(t, scenario, true);
      const session = await driver.open(options);
      const events = [];
      await assert.rejects(session.run('assignment', (k, m) => events.push(m)),
        scenario === 'auth' ? /授权失败/ : /连接提前关闭/);
      assert.equal(calls(), scenario === 'after-read' ? 1 : 0);
      assert.equal(events.length, 1);
    });
  }

  test('Antigravity model startup diagnostics require a matching failure, redact details and prioritize login', () => {
    const log = 'W1218 429 cache.go:272] Cache(retrieveUserQuotaSummary): failed to get model config: Post "https://secret": EOF\n';
    const failure = 'failed to construct executor: plan model not specified';
    assert.equal(modelFailure(log), undefined);
    assert.ok(modelFailure(log + failure).transient);
    assert.doesNotMatch(modelFailure(log + failure).message, /secret/);
    assert.ok(!modelFailure(failure).transient);
    assert.ok(!modelFailure(log + 'failed to get model config: 401\n' + failure).transient);
  });

  test('ACP uses trusted native tools with or without the legacy setting', async t => {
    for (const mcpOnly of [true, false, undefined]) {
      const adapter = acpAdapter({ ...config, mcpOnly });
      assert.equal(adapter.nativeTools, true);
      assert.equal(adapter.extraRoots, true);
      assert.equal(adapter.phases, false);
    }
    for (const option of [{ mcpOnly: null }, { mcpOnly: 'true' }, { command: 'relative' }, { args: [3] }, { resume: 1 }])
      assert.throws(() => acpAdapter({ ...config, ...option }), /Invalid ACP/);
    const { driver, options } = await setup(t, 'new');
    assert.equal(driver.resume, undefined);
    await assert.rejects(driver.open({ ...options, permissions: { writableRoots: ['relative'] } }), /授权/);
    await assert.rejects(driver.open({ ...options, readOnly: true }), /授权/);
    await assert.rejects(driver.open({ ...options, cwd: 'somewhere else' }), /授权/);
  });

  for (const scenario of ['new', 'load']) {
    test('ACP ' + scenario + ' limits native approval to this ticket, session, grant and turn', { timeout: 15000 }, async t => {
      const { driver, options, calls } = await setup(t, scenario, scenario === 'load');
      const session = driver.resume ? await driver.resume({ ...options, id }) : await driver.open(options);
      assert.equal(session.id, id);
      assert.equal(calls(), 0);
      const events = [];
      const response = await session.run('assignment', (...event) => events.push(event));
      assert.deepEqual(response, { status: 'completed', answer: 'final answer' });
      assert.equal(calls(), 1);
      assert.equal(events[0][0], 'start');
      assert.doesNotMatch(JSON.stringify(events), /secret|private|history/);
      await assert.rejects(session.run('again', () => {}));
      await driver.close();
    });
  }

  for (const scenario of ['grants', 'roots-new', 'roots-load', 'roots-cleared']) {
    test('ACP negotiates current roots and network permissions: ' + scenario, { timeout: 15000 }, async t => {
      const load = ['roots-load', 'roots-cleared'].includes(scenario);
      const { driver, options, calls } = await setup(t, scenario, load);
      const session = load ? await driver.resume({ ...options, id }) : await driver.open(options);
      assert.equal((await session.run('assignment', () => {})).status, 'completed');
      assert.equal(calls(), 1);
    });
  }

  test('ACP cancels once, immediately revokes tools and ignores late success', { timeout: 15000 }, async t => {
    const { driver, options, calls } = await setup(t, 'cancel');
    const session = await driver.open(options);
    const result = session.run('assignment', () => {});
    await session.interrupt();
    await session.interrupt();
    assert.deepEqual(await result, { status: 'interrupted' });
    assert.equal(calls(), 0);
  });

  test('ACP truncated turn cannot deliver', { timeout: 15000 }, async t => {
    const { driver, options } = await setup(t, 'truncated');
    const session = await driver.open(options);
    await assert.rejects(session.run('assignment', () => {}), /未完成/);
  });

  for (const scenario of ['v2', 'no-load', 'mismatch', 'extra', 'roots-broader', 'error', 'exit']) {
    test('ACP fails closed on ' + scenario + ' without echoing agent data', { timeout: 15000 }, async t => {
      const { driver, options } = await setup(t, scenario, scenario === 'no-load' || scenario === 'mismatch');
      await assert.rejects(driver.resume ? driver.resume({ ...options, id }) : driver.open(options), error =>
        error.safe && error.pause && !/secret|QUESTBOARD_BRIDGE/.test(error.message));
    });
  }

  test('Center receives a submission after the ACP agent writes its own project file', { timeout: 20000 }, async t => {
    const { Center } = await import('../dispatch/center.mjs');
    const { Store } = await import('../src/store.mjs');
    const { register } = await import('./index.mjs');
    const cwd = await mkdtemp(join(tmpdir(), 'questboard-acp-'));
    const registry = new Map();
    register(registry, 'local', acpAdapter({ ...config, args: fixture('center') }));
    const store = new Store(':memory:');
    const center = new Center(store, registry);
    t.after(async () => {
      await center.close();
      store.close();
      await rm(join(cwd, 'result.txt'), { force: true });
      await removeEmptyDir(cwd);
    });
    center.start();
    const { id: project } = store.createProject({ name: 'Demo' });
    const command = (action, data) => center.command('/api/center/' + action, { project, ...data });
    await command('settings', { cwd, engine: 'generic', provider: 'local', mode: 'manual', network: false, gitCommit: false });
    const ticket = store.create({ project, provider: 'local', title: 'ACP test', description: 'Read ticket and handbook' });
    await command('dispatch', { kind: 'once', ticket: ticket.id, revision: ticket.revision, paths: ['result.txt'], editor: false });
    await command('start');
    const job = () => center.snapshot(project).jobs.find(row => row.ticket === ticket.id);
    const deadline = Date.now() + 10000;
    while (['queued', 'starting', 'running'].includes(job().status) && Date.now() < deadline) await delay(20);
    assert.equal(job().status, 'review', job().reason);
    assert.equal(job().provider, 'local');
    assert.equal(store.get(ticket.id).result, 'ACP test');
    assert.equal(await readFile(join(cwd, 'result.txt'), 'utf8'), 'ACP test');
  });
}
