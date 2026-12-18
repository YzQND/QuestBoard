import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { claude, claudeDriver } from './claude.mjs';
import { capabilities, loadProviders, providers } from './index.mjs';

const self = fileURLToPath(import.meta.url);
const tool = 'mcp__questboard__questboard_read';
const answer = JSON.stringify({ status: 'review', result: 'ok', verification: 'tested', files: [] });
const send = value => console.log(JSON.stringify(value));

async function cli(scenario) {
  const flags = process.argv.slice(4);
  const value = name => { assert.ok(flags.includes(name)); return flags[flags.indexOf(name) + 1]; };
  assert.ok(flags.includes('-p') && !flags.includes('--restricted') && !flags.includes('--dangerously-skip-permissions'));
  const limited = scenario === 'analysis' || scenario === 'escape';
  assert.equal(value('--permission-mode'), limited ? 'dontAsk' : 'acceptEdits');
  assert.equal(value('--allowedTools'), tool);
  if (limited) {
    assert.equal(value('--tools'), 'Read');
    assert.ok(flags.includes('--strict-mcp-config') && flags.includes('Grep') && !flags.includes('--add-dir'));
    assert.ok(!flags.includes('Bash') && !flags.includes('PowerShell'));
  } else {
    assert.ok(!flags.includes('--tools') && flags.includes('Bash') && flags.includes('PowerShell'));
  }
  if (scenario === 'resume') {
    assert.equal(value('--add-dir'), process.cwd());
    assert.ok(!flags.includes('--disallowedTools') && flags.includes('WebFetch'));
  } else assert.equal(value('--disallowedTools'), 'WebFetch');
  assert.equal(value('--effort'), 'high');
  assert.equal(value('--model'), 'sonnet');
  assert.equal(value('--output-format'), 'stream-json');
  if (limited) assert.equal(JSON.parse(value('--settings')).disableAllHooks, true);
  assert.equal(JSON.parse(value('--mcp-config')).mcpServers.questboard.command, process.execPath);
  assert.ok(process.env.QUESTBOARD_BRIDGE_KEY);
  assert.equal(process.env.QUESTBOARD_URL, undefined);
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.ok(!flags.join(' ').includes(process.env.QUESTBOARD_BRIDGE_KEY));
  assert.ok(!flags.join(' ').includes('private prompt'));
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  assert.ok(prompt.includes('private prompt') && prompt.includes(tool));
  const id = value(scenario === 'resume' ? '--resume' : '--session-id');
  if (scenario === 'malformed') return console.log('invalid secret');
  const names = limited ? ['Read', 'Glob', 'Grep'] : ['Read', 'Edit', 'Write', 'Bash', 'PowerShell', 'FutureTool'];
  if (scenario === 'escape') names.push('Bash');
  if (scenario === 'extra') names.push('mcp__questboard__unexpected');
  send({ type: 'system', subtype: 'init', tools: [tool, 'EndConversation', ...names], session_id: id });
  send({ type: 'assistant', message: 'private intermediate text' });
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

  for (const scenario of ['new', 'resume', 'analysis', 'escape', 'cancel', 'error', 'exit', 'mismatch', 'extra', 'malformed']) {
    test('Claude Code CLI · ' + scenario, { timeout: 15000 }, async t => {
      const cwd = folder(t);
      const tools = [{ name: 'questboard_read', description: 'Test', inputSchema: { type: 'object' } }];
      const driver = claudeDriver({ cwd, tools, model: 'sonnet', effort: 'high' },
        { command: process.execPath, args: [self, '--fake-claude', scenario] });
      t.after(() => driver.close());
      await assert.rejects(driver.open({ cwd, readOnly: true, permissions: { writableRoots: [cwd] } }));
      await assert.rejects(driver.open({ cwd, permissions: { writableRoots: ['relative'] } }));
      await assert.rejects(driver.resume({ cwd, id: 'not-a-session' }));
      const id = randomUUID();
      const session = scenario === 'resume'
        ? await driver.resume({ cwd, id, permissions: { network: true, writableRoots: [cwd] } })
        : await driver.open({ cwd, readOnly: scenario === 'analysis' || scenario === 'escape' });
      if (scenario === 'resume') assert.equal(session.id, id);
      const events = [];
      const result = session.run('private prompt', (...event) => {
        events.push(event);
        if (scenario === 'cancel') void session.interrupt();
      });
      if (scenario === 'cancel') assert.deepEqual(await result, { status: 'interrupted' });
      else if (['new', 'resume', 'analysis'].includes(scenario)) {
        assert.deepEqual(await result, { status: 'completed', answer });
        assert.equal(events[0][0], 'start');
      } else await assert.rejects(result, error => error.safe && error.pause && !/secret/.test(error.message));
      assert.doesNotMatch(JSON.stringify(events), /private|secret/);
      await driver.close();
    });
  }
}
