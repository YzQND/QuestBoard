import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { claude, claudeDriver } from './claude.mjs';
import { capabilities, loadProviders, providers } from './index.mjs';
import { agentEnvironment, spawnLines } from './process.mjs';

const self = fileURLToPath(import.meta.url);
const tool = 'mcp__questboard__questboard_read';
const writer = 'mcp__questboard__write_project_file';
const answer = JSON.stringify({ status: 'review', result: 'ok', verification: 'tested', files: [] });
const send = value => console.log(JSON.stringify(value));

async function saveDocument({ command, args }) {
  const relay = spawn(command, args, { windowsHide: true });
  const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
  const send = msg => relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    assert.ok(JSON.parse((await lines.next()).value).result);
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/call', params: { name: 'write_project_file', arguments: { path: 'docs/test.md' } } });
    assert.equal(JSON.parse((await lines.next()).value).result.content[0].text, 'docs/test.md');
  } finally { relay.stdin.end(); }
}

async function cli(scenario) {
  const flags = process.argv.slice(4);
  const value = name => { assert.ok(flags.includes(name)); return flags[flags.indexOf(name) + 1]; };
  assert.ok(flags.includes('-p') && !flags.includes('--restricted') && !flags.includes('--dangerously-skip-permissions'));
  const pure = scenario.startsWith('pure');
  const chat = pure || scenario.startsWith('chat');
  const bound = scenario.includes('-bound');
  const readOnly = (bound && !scenario.endsWith('-write')) || scenario.startsWith('analysis');
  const network = chat ? !scenario.endsWith('-offline') : ['resume', 'analysis-online'].includes(scenario);
  assert.equal(value('--permission-mode'), readOnly ? 'dontAsk' : 'acceptEdits');
  for (const flag of ['--tools', '--strict-mcp-config', '--disable-slash-commands', '--settings'])
    assert.ok(!flags.includes(flag));
  assert.deepEqual(value('--allowedTools').split(','), [
    bound ? writer : tool, ...(readOnly ? [] : ['Bash', 'PowerShell']), ...(network ? ['WebFetch', 'WebSearch'] : []),
  ]);
  assert.deepEqual(flags.includes('--disallowedTools') ? value('--disallowedTools').split(',') : [], [
    ...(readOnly ? ['Edit(./**)'] : []), ...(network ? [] : ['WebFetch', 'WebSearch']),
  ]);
  if (scenario === 'resume') assert.equal(value('--add-dir'), process.cwd());
  else if (scenario.endsWith('-image')) assert.equal(value('--add-dir'), join(process.cwd(), 'chat uploads'));
  else assert.ok(!flags.includes('--add-dir'));
  assert.equal(value('--effort'), 'high');
  assert.equal(value('--model'), 'sonnet');
  assert.equal(value('--output-format'), 'stream-json');
  assert.equal(process.env.ENABLE_TOOL_SEARCH, 'auto');
  assert.equal(JSON.parse(value('--mcp-config')).mcpServers.questboard.command, process.execPath);
  assert.ok(process.env.QUESTBOARD_BRIDGE_KEY);
  const port = scenario === 'new' ? '4021' : scenario === 'resume' ? '4022' : undefined;
  assert.equal(process.env.MCP_NATIVE_PORT, port);
  assert.equal(process.env.QB_MCP_PORT, port);
  assert.equal(process.env.QUESTBOARD_URL, undefined);
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.ok(!flags.join(' ').includes(process.env.QUESTBOARD_BRIDGE_KEY));
  assert.ok(!flags.join(' ').includes('private prompt'));
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const id = value(scenario.includes('resume') ? '--resume' : '--session-id');
  if (chat) {
    assert.ok(flags.includes('--include-partial-messages'));
    assert.equal(process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, '0');
    if (pure) assert.ok(!flags.includes('--append-system-prompt'));
    else assert.equal(value('--append-system-prompt'), 'Discuss design');
    assert.equal(value('--input-format'), 'stream-json');
    const content = [{ type: 'text', text: 'private prompt\n@Design.md' }];
    if (scenario.endsWith('-image')) content.push(
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'AQ==' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Ag==' } });
    assert.deepEqual(JSON.parse(prompt), { type: 'user', session_id: id, parent_tool_use_id: null,
      message: { role: 'user', content } });
  } else {
    assert.equal(process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, '0');
    assert.ok(!flags.includes('--input-format') && prompt.includes('private prompt') && prompt.includes(tool));
  }
  if (scenario === 'malformed') return console.log('invalid secret');
  const names = ['Read', 'Edit', 'Write', 'Bash', 'PowerShell', 'Agent', 'FutureTool', 'mcp__plugin__query'];
  if (scenario === 'extra') names.push('mcp__questboard__unexpected');
  if (scenario !== 'missing') names.push(bound ? writer : tool);
  send({ type: 'system', subtype: 'init', tools: ['EndConversation', ...names], session_id: id });
  send({ type: 'assistant', message: 'private intermediate text' });
  if (chat) {
    if (bound) await saveDocument(JSON.parse(value('--mcp-config')).mcpServers.questboard);
    for (const name of [bound ? writer : tool, readOnly ? 'Bash' : 'Write', 'FutureTool'])
      send({ type: 'stream_event', event: { content_block: { type: 'tool_use', name } } });
    for (const [type, text] of [['thinking_delta', 'private'], ['text_delta', 'public']])
      send({ type: 'stream_event', event: { delta: { type, text } } });
  }
  if (scenario === 'cancel') return setInterval(() => {}, 10000);
  if (scenario === 'exit') process.exitCode = 1;
  send({ type: 'result', subtype: 'success', session_id: scenario === 'mismatch' ? randomUUID() : id,
    is_error: scenario === 'error', result: scenario === 'error' ? 'secret' : answer });
}

if (process.argv[2] === '--fake-claude') {
  await cli(process.argv[3]);
} else {
  function folder(t) {
    const dir = mkdtempSync(join(tmpdir(), 'qb-claude-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  test('concurrent agent processes get only their grant, without mutating a parent editor shell', async t => {
    const cwd = folder(t);
    const inherited = ['mcp_native_port', 'QB_MCP_PORT'];
    for (const name of inherited) {
      const original = process.env[name];
      t.after(() => {
        if (original === undefined) delete process.env[name];
        else process.env[name] = original;
      });
      process.env[name] = '3000';
    }
    for (const port of [0, 1.5, 65536, '4001']) assert.throws(() => agentEnvironment(port), /MCP/);
    const source = `console.log(JSON.stringify(Object.entries(process.env)
      .filter(([name]) => /^(MCP_NATIVE_PORT|QB_MCP_PORT)$/i.test(name)).sort()))`;
    await Promise.all([4011, 4012, null, undefined].map(async mcpPort => {
      const done = Promise.withResolvers();
      let received;
      const child = spawnLines({ command: process.execPath, args: ['-e', source], cwd, mcpPort,
        onLine: value => { received = value; }, onExit: done.resolve });
      try {
        assert.equal(await done.promise, 0);
        assert.deepEqual(received, mcpPort ? [['MCP_NATIVE_PORT', String(mcpPort)], ['QB_MCP_PORT', String(mcpPort)]] : []);
      } finally { await child.close(); }
    }));
    for (const name of inherited) assert.equal(process.env[name], '3000');
  });

  test('only startup config adds ACP and third-party providers, without exposing their settings', async t => {
    const file = join(folder(t), 'runners.json');
    const example = fileURLToPath(new URL('../examples/adapter.mjs', import.meta.url));
    const config = { name: 'ACP', command: process.execPath, args: ['private'] };
    assert.deepEqual([...(await loadProviders(file, '')).keys()], ['codex', 'claude']);
    const save = acp => writeFileSync(file, JSON.stringify({ acp }));
    save({ studio: config });
    const registry = await loadProviders(file, example);
    assert.deepEqual([...registry.keys()], ['codex', 'claude', 'studio', 'line-counter']);
    assert.ok(!providers.has('studio'));
    const publicData = capabilities('studio', registry.get('studio'));
    assert.equal(publicData.nativeTools, true);
    assert.equal(publicData.sandbox, false);
    assert.equal(publicData.extraRoots, true);
    assert.doesNotMatch(JSON.stringify(publicData), /private|command|args/);
    await assert.rejects(loadProviders(file, 'relative.mjs'));
    for (const acp of [{ codex: config }, { claude: config }, { mcp: config }, { 'line-counter': config },
      { local: { ...config, command: 'relative' } }, { local: { ...config, mcpOnly: 1 } },
      { local: { ...config, shell: true } }, []]) {
      save(acp);
      await assert.rejects(loadProviders(file, example));
    }
  });

  test('Claude Code discovery fails closed and its catalog does not need an account', t => {
    const before = process.env.QUESTBOARD_CLAUDE_BIN;
    t.after(() => {
      if (before === undefined) delete process.env.QUESTBOARD_CLAUDE_BIN;
      else process.env.QUESTBOARD_CLAUDE_BIN = before;
    });
    process.env.QUESTBOARD_CLAUDE_BIN = 'relative';
    assert.throws(() => claude.catalog(), error => error.safe && error.pause);
    process.env.QUESTBOARD_CLAUDE_BIN = process.execPath;
    assert.deepEqual(claude.catalog().models.map(m => m.id), ['sonnet', 'opus', 'haiku']);
  });

  const failures = ['error', 'exit', 'mismatch', 'missing', 'malformed'];
  for (const scenario of ['new', 'resume', 'analysis', 'analysis-online', 'chat', 'chat-image', 'pure', 'pure-image',
    'chat-bound', 'pure-bound', 'chat-bound-write', 'chat-bound-offline', 'chat-resume-bound', 'chat-resume-bound-write',
    'extra', 'cancel', ...failures]) {
    test('Claude Code CLI · ' + scenario, { timeout: 15000 }, async t => {
      const cwd = folder(t);
      const pure = scenario.startsWith('pure');
      const bound = scenario.includes('-bound');
      const tools = [{ name: bound ? 'write_project_file' : 'questboard_read', description: 'Test',
        inputSchema: { type: 'object' }, call: ({ path }) => ({ text: path }) }];
      const mcpPort = scenario === 'new' ? 4021 : scenario === 'resume' ? 4022 : null;
      const chat = pure ? {} : scenario.startsWith('chat') ? { instructions: 'Discuss design' } : undefined;
      const images = scenario.endsWith('-image') ? ['data:image/webp;base64,AQ==', 'data:image/png;base64,Ag=='] : [];
      if (images.length) chat.attachments = join(cwd, 'chat uploads');
      const search = process.env.ENABLE_TOOL_SEARCH;
      process.env.ENABLE_TOOL_SEARCH = 'auto';
      const original = process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS;
      process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '0';
      t.after(() => {
        if (search === undefined) delete process.env.ENABLE_TOOL_SEARCH;
        else process.env.ENABLE_TOOL_SEARCH = search;
        if (original === undefined) delete process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS;
        else process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = original;
      });
      const driver = claudeDriver({ cwd, tools, model: 'sonnet', effort: 'high', mcpPort, chat },
        { command: process.execPath, args: [self, '--fake-claude', scenario] });
      t.after(() => driver.close());
      await assert.rejects(driver.open({ cwd, readOnly: true, permissions: { writableRoots: [cwd] } }));
      await assert.rejects(driver.open({ cwd, permissions: { writableRoots: ['relative'] } }));
      await assert.rejects(driver.resume({ cwd, id: 'not-a-session' }));
      const id = randomUUID();
      const readOnly = (bound && !scenario.endsWith('-write')) || scenario.startsWith('analysis');
      const permissions = scenario === 'resume' ? { network: true, writableRoots: [cwd] }
        : scenario === 'analysis-online' ? { network: true } : scenario.endsWith('-offline') ? { network: false } : {};
      const policy = { cwd, readOnly, permissions };
      const session = scenario.includes('resume') ? await driver.resume({ ...policy, id }) : await driver.open(policy);
      if (scenario.includes('resume')) assert.equal(session.id, id);
      const events = [];
      const result = session.run(chat ? 'private prompt\n@Design.md' : 'private prompt', (...event) => {
        events.push(event);
        if (scenario === 'cancel') void session.interrupt();
      }, images);
      if (scenario === 'cancel') assert.deepEqual(await result, { status: 'interrupted' });
      else if (!failures.includes(scenario)) {
        assert.deepEqual(await result, { status: 'completed', answer });
        assert.equal(events[0][0], 'start');
        if (chat) assert.deepEqual(events.slice(1), [['tool', readOnly ? 'Bash' : 'Write'], ['tool', 'FutureTool'], ['delta', 'public']]);
        assert.equal(process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, '0');
      } else await assert.rejects(result, error => error.safe && error.pause && !/secret/.test(error.message));
      assert.doesNotMatch(JSON.stringify(events), /private|secret/);
      await driver.close();
    });
  }
}
