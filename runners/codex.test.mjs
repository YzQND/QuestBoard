import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { codex, codexCatalog, createDriver } from './codex.mjs';
import { providers } from './index.mjs';

const cwd = process.cwd();
const result = { cwd, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false },
  modelProvider: 'openai', thread: { id: 'test' } };
const rateLimits = { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 12 } } };
const paused = error => error.pause && error.safe && !error.message.includes('private');

function fixture(override = {}) {
  const calls = [], events = [];
  let stopped = false, notify, callTool, mcpPort;
  function transport(options) {
    mcpPort = options.mcpPort;
    notify = options.notify;
    callTool = options.callTool;
    return {
      async init() {},
      async call(method, params) {
        calls.push({ method, params });
        if (typeof override[method] === 'function') return override[method](params);
        return {
          'config/read': { config: {} },
          'account/read': { account: { type: 'chatgpt' } },
          'account/rateLimits/read': rateLimits,
          'thread/start': result,
          'thread/resume': result,
          ...override,
        }[method];
      },
      async close() { stopped = true; },
    };
  }
  return {
    calls, events, stopped: () => stopped,
    catalog: root => codexCatalog({ cwd: root }, transport),
    create: (lab = false, tools = [], selection = {}) => createDriver({ cwd, tools, ...selection }, lab, transport),
    get callTool() { return callTool; },
    get mcpPort() { return mcpPort; },
    notify: (method, params) => notify(method, { threadId: 'test', ...params }),
    emit: (kind, text) => events.push({ kind, text }),
    sent: method => calls.find(c => c.method === method)?.params,
  };
}

test('catalog reads all visible models with project defaults and no account data or model requests', async () => {
  assert.equal(providers.get('codex').catalog, codexCatalog);
  const f = fixture({
    'config/read': { config: { model: 'selected', model_reasoning_effort: 'novel', secret: 'private' } },
    'account/read': { account: { type: 'chatgpt', email: 'private' } },
    'model/list': ({ cursor }) => cursor ? { data: [
      { id: 'ui', model: 'selected', displayName: 'Selected Model', defaultReasoningEffort: 'normal',
        supportedReasoningEfforts: [{ reasoningEffort: 'normal' }, { reasoningEffort: 'novel', description: 'private' }] },
    ] } : { data: [
      { model: 'plain', isDefault: true, supportedReasoningEfforts: [] },
      { model: 'private', hidden: true },
    ], nextCursor: 'more' },
  });
  assert.deepEqual(await f.catalog(cwd), {
    models: [
      { id: 'plain', name: 'plain', defaultEffort: '', efforts: [] },
      { id: 'selected', name: 'Selected Model', defaultEffort: 'normal',
        efforts: [{ id: 'normal', name: 'Normal' }, { id: 'novel', name: 'Novel' }] },
    ],
    defaultModel: 'selected', defaultEffort: 'novel',
  });
  assert.deepEqual(f.calls.map(c => c.method), ['config/read', 'account/read', 'model/list', 'model/list']);
  assert.deepEqual(f.sent('config/read'), { cwd, includeLayers: false });
  assert.equal(f.sent('model/list').includeHidden, false);
  assert.equal(f.calls.at(-1).params.cursor, 'more');
  assert.equal(f.stopped(), true);
});

test('catalog uses supported defaults when base configuration is absent or obsolete', async () => {
  for (const config of [{}, { model: 'retired', model_reasoning_effort: 'obsolete' }]) {
    const f = fixture({
      'config/read': { config },
      'model/list': { data: [{ model: 'live', isDefault: true, defaultReasoningEffort: 'first',
        supportedReasoningEfforts: [{ reasoningEffort: 'first' }] }] },
    });
    const catalog = await f.catalog('');
    assert.equal(f.sent('config/read').cwd, undefined);
    assert.equal(catalog.defaultModel, 'live');
    assert.equal(catalog.defaultEffort, 'first');
  }
});

test('catalog checks login, rejects incomplete listings and always closes the private pipe', async () => {
  for (const override of [
    { 'account/read': { account: { type: 'apiKey' } } },
    { 'model/list': { data: [] } },
    { 'model/list': { data: [{ model: 'test' }], nextCursor: 'repeated' } },
  ]) {
    const f = fixture(override);
    await assert.rejects(f.catalog(), paused);
    if (override['account/read']) assert.equal(f.sent('model/list'), undefined);
    assert.equal(f.stopped(), true);
  }
});

test('model and effort stay scoped to every phase and turn without changing the sandbox or global config', async () => {
  const selection = { model: 'selected', effort: 'novel' };
  for (const [method, readOnly] of [['thread/start', true], ['thread/resume', false]]) {
    const response = { ...result, model: selection.model, reasoningEffort: selection.effort,
      sandbox: readOnly ? { type: 'readOnly' } : result.sandbox };
    const f = fixture({ [method]: response });
    const driver = await f.create(false, [], selection);
    const session = readOnly ? await driver.open({ readOnly, permissions: { network: true } })
      : await driver.resume({ id: 'test' });
    const settings = f.sent(method);
    assert.equal(settings.model, selection.model);
    assert.equal(settings.config.model_reasoning_effort, selection.effort);
    assert.ok(!Object.hasOwn(settings.config, 'features.multi_agent'));
    const turn = session.run('phase', f.emit);
    const params = f.sent('turn/start');
    assert.equal(params.model, selection.model);
    assert.equal(params.effort, selection.effort);
    if (readOnly) assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: true });
    f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
    await turn;
    assert.deepEqual(f.calls.filter(c => c.method.startsWith('config/')).map(c => c.method), ['config/read']);
    await driver.close();
  }
});

test('Codex applies only this phase’s UE port to its process and shell allowlist', async () => {
  const legacy = { inherit: 'none', include_only: ['PATH', 'HOME'], set: { OTHER: 'private' } };
  const filters = { filters: { PATH: 'include', HOME: 'include', 'SECRET*': 'exclude' } };
  for (const [mcpPort, resume, policy] of [[4090, false, legacy], [4091, true, filters],
    [4092, true, { filters: { 'SECRET*': 'exclude' } }], [null, true, legacy]]) {
    const original = structuredClone(policy);
    const f = fixture({ 'config/read': { config: { shell_environment_policy: policy } } });
    const driver = await f.create(false, [], { mcpPort });
    if (resume) await driver.resume({ id: 'test' });
    else await driver.open();
    assert.equal(f.mcpPort, mcpPort);
    const { config } = f.sent(resume ? 'thread/resume' : 'thread/start');
    for (const name of ['MCP_NATIVE_PORT', 'QB_MCP_PORT']) {
      assert.equal(config['shell_environment_policy.set.' + name], mcpPort ? String(mcpPort) : undefined);
      assert.equal(config['shell_environment_policy.filters.' + name], policy === filters ? 'include' : undefined);
    }
    assert.deepEqual(config['shell_environment_policy.include_only'],
      policy === legacy && mcpPort ? ['PATH', 'HOME', 'MCP_NATIVE_PORT', 'QB_MCP_PORT'] : undefined);
    assert.deepEqual(policy, original);
    assert.doesNotMatch(JSON.stringify(config), /private/);
    await driver.close();
  }
});

test('a mismatched model or effort fails before starting a turn', async () => {
  for (const selection of [{ model: 'different' }, { effort: 'different' }]) {
    const f = fixture({ 'thread/resume': { ...result, model: 'selected', reasoningEffort: 'novel' } });
    const driver = await f.create(false, [], selection);
    await assert.rejects(driver.resume({ id: 'test' }), paused);
    assert.equal(f.sent('turn/start'), undefined);
    await driver.close();
  }
});

test('a new thread uses the exact local project across pages and stores a title outside the prompt', async () => {
  const title = '#014 雪地/沙地脚印表现优化';
  const f = fixture({
    'project/list': ({ cursor }) => cursor
      ? { data: [{ id: 'match', roots: [{ path: cwd + '/' }] }] }
      : { data: [{ id: 'other', roots: [{ path: cwd + '/sub' }] }], nextCursor: 'page2' },
    'thread/start': { ...result, thread: { id: 'test', projectId: 'match' } },
  });
  const driver = await f.create();
  const session = await driver.open({ title, save: true });
  assert.equal(f.sent('thread/start').projectId, 'match');
  assert.deepEqual(f.sent('thread/name/set'), { threadId: 'test', name: title });
  const answer = session.run('short prompt', f.emit);
  assert.deepEqual(f.sent('turn/start').input, [{ type: 'text', text: 'short prompt' }]);
  f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  await answer;
  await driver.resume({ id: session.id, title: 'do not overwrite' });
  assert.equal(f.sent('thread/resume').projectId, undefined);
  assert.equal(f.calls.filter(c => c.method === 'thread/name/set').length, 1);
  assert.equal(f.calls.filter(c => c.method === 'project/list').length, 2);
});

test('no project guessing when an exact, single-root match cannot be confirmed', async () => {
  const match = { id: 'a', roots: [{path: cwd}] };
  for (const listing of [
    { data: [] },
    { data: [{ id: 'a', roots: [{ path: cwd }, { path: cwd + '/elsewhere' }] }] },
    ({ cursor }) => cursor ? { data: [{ ...match, id: 'b' }] } : { data: [match], nextCursor: 'more' },
    () => { throw Object.assign(new Error(), { rpcCode: -32601 }); },
  ]) {
    const f = fixture({ 'project/list': listing });
    const driver = await f.create();
    await driver.open({ title: '#001 test' });
    assert.equal(f.sent('thread/start').projectId, undefined);
    assert.equal(f.sent('thread/name/set').name, '#001 test');
  }
});

test('optional sidebar operations keep compatibility without ignoring a policy failure', async () => {
  const f = fixture({
    'project/list': { data: [] },
    'thread/name/set': () => { throw Object.assign(new Error('private'), { rpcCode: -32601 }); },
  });
  const session = await (await f.create()).open({ title: '#002 test' });
  const turn = session.run('test', f.emit);
  f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  await turn;
  assert.equal(f.events.filter(event => event.kind === 'status').length, 2);
  assert.doesNotMatch(JSON.stringify(f.events), /private/);
  const denied = fixture({ 'project/list': () => { throw new Error('permission denied'); } });
  await assert.rejects((await denied.create()).open({ title: '#002 test' }), /permission denied/);
  assert.equal(denied.sent('thread/start'), undefined);
});

test('only the isolated lab has fixed instructions; production offers task readers on start', async () => {
  const reader = {
    name: 'ticket', description: 'Read current ticket',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async call() { return { text: 'private task' }; },
  };
  const f = fixture();
  const session = await (await f.create(false, [reader])).open();
  const start = f.sent('thread/start');
  assert.ok(!Object.hasOwn(start, 'developerInstructions'));
  assert.deepEqual(start.dynamicTools, [{ type: 'function', name: reader.name, description: reader.description,
    inputSchema: reader.inputSchema, deferLoading: false }]);
  const params = { threadId: 'test', turnId: 't', tool: reader.name, arguments: {}, callId: 'a' };
  assert.equal((await f.callTool(params)).success, false);
  const turn = session.run('short prompt', f.emit);
  assert.equal((await f.callTool(params)).success, false);
  f.notify('turn/started', { turn: { id: 't' } });
  for (const patch of [{ threadId: 'other' }, { turnId: 'other' }, { tool: 'approval' },
    { namespace: 'other' }, { arguments: [] }, { arguments: null }]) {
    assert.equal((await f.callTool({ ...params, ...patch })).success, false);
  }
  assert.deepEqual(await f.callTool(params), { success: true,
    contentItems: [{ type: 'inputText', text: 'private task' }] });
  f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  assert.equal((await f.callTool(params)).success, false);
  await turn;
  assert.doesNotMatch(JSON.stringify([f.calls, f.events]), /private/);

  const g = fixture({ 'thread/start': { ...result, sandbox: { type: 'readOnly' } } });
  await (await g.create(true, [reader])).open();
  assert.ok(g.sent('thread/start').developerInstructions);
  assert.equal(g.sent('thread/start').config['features.multi_agent'], false);
  assert.equal(g.sent('thread/start').dynamicTools, undefined);
  assert.equal(g.callTool, undefined);
});

const chatResult = { ...result, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review',
  sandbox: { type: 'workspaceWrite', networkAccess: true } };

test('protected Codex chats retain native agents and network while routing edits through the project tool', async () => {
  const read = { ...result, sandbox: { type: 'readOnly', networkAccess: false } };
  const writer = { name: 'write_project_file', description: 'Save document', inputSchema: { type: 'object' },
    call: ({ path }) => ({ text: path }) };
  for (const chat of [{}, { instructions: 'Discuss design' }]) {
    const f = fixture({ 'thread/start': read, 'thread/resume': read });
    const driver = await f.create(false, [writer], { chat });
    const first = await driver.open({ readOnly: true });
    const session = await driver.resume({ id: first.id, readOnly: true });
    for (const params of [f.sent('thread/start'), f.sent('thread/resume')]) {
      assert.equal(params.sandbox, 'read-only');
      assert.equal(params.approvalPolicy, 'never');
      assert.ok(!Object.hasOwn(params.config, 'features.multi_agent'));
      assert.equal(params.config['sandbox_workspace_write.writable_roots'], undefined);
      assert.equal(params.developerInstructions, chat.instructions);
    }
    assert.equal(f.sent('thread/start').dynamicTools[0].name, writer.name);
    const turn = session.run('save notes', f.emit);
    assert.deepEqual(f.sent('turn/start').sandboxPolicy, { type: 'readOnly', networkAccess: true });
    f.notify('turn/started', { turn: { id: 't' } });
    const reply = await f.callTool({ threadId: 'test', turnId: 't', tool: writer.name, callId: 'save',
      arguments: { path: 'docs/test.md' } });
    assert.deepEqual(reply, { success: true, contentItems: [{ type: 'inputText', text: 'docs/test.md' }] });
    f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
    await turn;
    await driver.close();
  }
});

test('writable Codex chats use native auto review, network and workspace writes on start and resume', async () => {
  for (const chat of [{}, { instructions: 'Design only' }]) {
    const f = fixture({ 'thread/start': chatResult, 'thread/resume': chatResult });
    const tools = [{ name: 'create_ticket', description: 'Publish', inputSchema: { type: 'object' } }];
    const driver = await f.create(false, tools, { chat });
    const first = await driver.open({ readOnly: false });
    const session = await driver.resume({ id: first.id, readOnly: false });
    for (const params of [f.sent('thread/start'), f.sent('thread/resume')]) {
      assert.equal(params.sandbox, 'workspace-write');
      assert.equal(params.approvalPolicy, 'on-request');
      assert.equal(params.approvalsReviewer, 'auto_review');
      assert.ok(!Object.hasOwn(params.config, 'features.multi_agent'));
      assert.equal(params.config['sandbox_workspace_write.network_access'], true);
      assert.deepEqual(params.runtimeWorkspaceRoots, [cwd]);
      assert.deepEqual(params.config['sandbox_workspace_write.writable_roots'], []);
      assert.equal(params.developerInstructions, chat.instructions);
    }
    assert.equal(f.sent('thread/start').dynamicTools[0].name, 'create_ticket');
    assert.equal(f.sent('thread/resume').dynamicTools, undefined);
    assert.equal(typeof f.callTool, 'function');
    const url = 'data:image/png;base64,AQ==';
    const turn = session.run('design', f.emit, [url]);
    assert.deepEqual(f.sent('turn/start').input, [{ type: 'text', text: 'design' }, { type: 'image', url }]);
    f.notify('item/agentMessage/delta', { delta: 'visible' });
    f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
    await turn;
    assert.deepEqual(f.events, [{ kind: 'delta', text: 'visible' }]);
    await driver.close();
  }
});

test('a resumed chat adopts the current write scope and explicit project network setting', async () => {
  const protectedChat = { ...result, sandbox: { type: 'readOnly', networkAccess: false } };
  const offline = { ...chatResult, sandbox: result.sandbox };
  let id;
  for (const [readOnly, response] of [[false, chatResult], [true, protectedChat], [false, offline]]) {
    const method = id ? 'thread/resume' : 'thread/start';
    const f = fixture({ [method]: response });
    const driver = await f.create(false, [], { chat: {} });
    const session = id ? await driver.resume({ id, readOnly, permissions: { network: false } }) : await driver.open();
    id = session.id;
    const params = f.sent(method);
    assert.equal(params.sandbox, readOnly ? 'read-only' : 'workspace-write');
    assert.equal(params.approvalPolicy, readOnly ? 'never' : 'on-request');
    if (!readOnly) assert.equal(params.config['sandbox_workspace_write.network_access'], response.sandbox.networkAccess);
    const turn = session.run('continue', f.emit);
    assert.equal(f.sent('turn/start').sandboxPolicy, undefined);
    f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
    await turn;
    await driver.close();
  }
});

test('Codex chat stops if the server changes the approval policy or reviewer', async () => {
  for (const change of [{ approvalPolicy: 'never' }, { approvalsReviewer: 'user' }]) {
    const mismatch = { ...chatResult, ...change };
    const f = fixture({ 'thread/start': mismatch, 'thread/resume': mismatch });
    const driver = await f.create(false, [], { chat: {} });
    await assert.rejects(driver.open(), paused);
    await assert.rejects(driver.resume({ id: 'test' }), paused);
    assert.equal(f.sent('turn/start'), undefined);
    await driver.close();
  }
});

test('resume binds fresh image reader, suppresses bad URLs and discards interrupted tool results', async () => {
  const f = fixture();
  const gate = Promise.withResolvers();
  const image = 'data:image/webp;base64,AQ==';
  const reader = {
    name: 'attachment',
    async call({ id }) {
      if (id === 2) await gate.promise;
      if (id === 3) throw new Error('private error');
      return { text: 'private caption', image: id === 4 ? 'https://private.invalid/' : image };
    },
  };
  const session = await (await f.create(false, [reader])).resume({ id: 'test' });
  assert.equal(f.sent('thread/resume').dynamicTools, undefined);
  assert.ok(!Object.hasOwn(f.sent('thread/resume'), 'developerInstructions'));
  const turn = session.run('continue', f.emit);
  f.notify('turn/started', { turn: { id: 't' } });
  const call = id => f.callTool({ threadId: 'test', turnId: 't', tool: reader.name, arguments: { id }, callId: String(id) });
  assert.deepEqual(await call(1), { success: true, contentItems: [
    { type: 'inputText', text: 'private caption' }, { type: 'inputImage', imageUrl: image },
  ] });
  for (const id of [3, 4]) {
    const reply = await call(id);
    assert.equal(reply.success, false);
    assert.doesNotMatch(JSON.stringify(reply), /private/);
  }
  const late = call(2);
  await session.interrupt();
  gate.resolve();
  assert.equal((await late).success, false);
  f.notify('turn/completed', { turn: { id: 't', status: 'interrupted' } });
  await turn;
  assert.doesNotMatch(JSON.stringify([f.calls, f.events]), /private|base64/);
});

test('the runner verifies login and included usage before opening a thread', async () => {
  for (const override of [
    { 'config/read': { config: { chatgpt_base_url: 'https://example.invalid/' } } },
    { 'account/read': { account: { type: 'apiKey' } } },
    { 'account/rateLimits/read': { ordinaryUsageAllowed: null } },
    { 'account/rateLimits/read': { ...rateLimits, rateLimits: { spendControlReached: true } } },
    { 'account/rateLimits/read': { ...rateLimits, rateLimits: { primary: { usedPercent: 100 } } } },
  ]) {
    const f = fixture(override);
    await assert.rejects(f.create(), paused);
    assert.equal(f.stopped(), true);
    assert.ok(!f.sent('thread/start'));
  }
});

test('phase changes verify read-only start, writable resume and read-only resume in new drivers', async () => {
  assert.equal(providers.get('codex').phases, true);
  const readOnly = { ...result, sandbox: { type: 'readOnly', networkAccess: false } };
  let id;
  for (const [method, limited] of [['thread/start', true], ['thread/resume', false], ['thread/resume', true]]) {
    const f = fixture({ [method]: limited ? readOnly : result });
    const driver = await f.create();
    const session = id
      ? await driver.resume({ cwd, id, readOnly: limited })
      : await driver.open({ cwd, save: true, readOnly: limited });
    if (id) assert.equal(f.sent(method).threadId, id);
    id = session.id;
    assert.equal(f.sent(method).sandbox, limited ? 'read-only' : 'workspace-write');
    assert.equal(f.sent(method).approvalPolicy, 'never');
    assert.equal(f.sent(method).approvalsReviewer, undefined);
    assert.equal(f.sent(method).config.model_reasoning_effort, undefined);
    const turn = session.run('phase', f.emit);
    assert.ok(!Object.hasOwn(f.sent('turn/start'), 'sandboxPolicy'));
    assert.ok(!Object.hasOwn(f.sent('turn/start'), 'model'));
    assert.ok(!Object.hasOwn(f.sent('turn/start'), 'effort'));
    f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
    await turn;
    await driver.close();
  }
});

test('network follows the grant and temporary and additional directories require a writable phase', async () => {
  const roots = [join(cwd, 'cache A'), join(cwd, 'cache B')];
  const permissions = { network: true, writableRoots: roots };
  let id;
  for (const [method, readOnly] of [['thread/start', true], ['thread/resume', false], ['thread/resume', true]]) {
    const sandbox = readOnly
      ? { type: 'readOnly', networkAccess: false }
      : { type: 'workspaceWrite', networkAccess: true, writableRoots: roots.toReversed(),
          excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    const f = fixture({ [method]: { ...result, sandbox, runtimeWorkspaceRoots: [cwd] } });
    const driver = await f.create();
    const options = { readOnly, permissions };
    const session = id ? await driver.resume({ ...options, id }) : await driver.open(options);
    id = session.id;
    const params = f.sent(method);
    assert.deepEqual(params.runtimeWorkspaceRoots, [cwd]);
    assert.equal(params.approvalPolicy, 'never');
    if (readOnly) {
      assert.equal(params.sandbox, 'read-only');
      const turn = session.run('read', f.emit);
      assert.deepEqual(f.sent('turn/start').sandboxPolicy, { type: 'readOnly', networkAccess: true });
      f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
      await turn;
      assert.equal(params.config['sandbox_workspace_write.writable_roots'], undefined);
    } else {
      assert.equal(params.sandbox, 'workspace-write');
      assert.equal(params.config['sandbox_workspace_write.network_access'], true);
      assert.deepEqual(params.config['sandbox_workspace_write.writable_roots'], roots);
      assert.equal(params.config['sandbox_workspace_write.exclude_tmpdir_env_var'], false);
      assert.equal(params.config['sandbox_workspace_write.exclude_slash_tmp'], false);
    }
    await driver.close();
  }
  const f = fixture({ 'thread/start': { ...result, sandbox: { type: 'readOnly', networkAccess: false } } });
  await (await f.create(true)).open({ permissions });
  assert.equal(f.sent('thread/start').sandbox, 'read-only');
  assert.equal(f.sent('thread/start').permissions, undefined);
  assert.equal(f.sent('thread/start').config['sandbox_workspace_write.writable_roots'], undefined);
});

test('a malformed grant or a different effective sandbox never reaches the model', async () => {
  const roots = [join(cwd, 'cache'), join(cwd, 'logs')];
  const invalid = fixture();
  const driver = await invalid.create();
  for (const permissions of [null, { network: 'yes' }, { writableRoots: 'tmp' },
    { writableRoots: ['.', '..'] }, { writableRoots: [roots[0], roots[0]] }]) {
    await assert.rejects(driver.open({ permissions }), paused);
  }
  assert.ok(!invalid.sent('thread/start'));
  const permissions = { network: true, writableRoots: roots };
  const sandbox = { type: 'workspaceWrite', networkAccess: true, writableRoots: roots };
  for (const patch of [
    { sandbox: { ...sandbox, networkAccess: false } },
    { sandbox: { ...sandbox, writableRoots: roots.slice(1) } },
    { sandbox: { ...sandbox, writableRoots: [roots[0], roots[0]] } },
    { sandbox: { ...sandbox, writableRoots: [...roots, cwd] } },
    { sandbox: { ...sandbox, excludeTmpdirEnvVar: true } },
    { runtimeWorkspaceRoots: [cwd, join(cwd, 'unexpected')] },
  ]) {
    const f = fixture({ 'thread/resume': { ...result, sandbox, ...patch } });
    await assert.rejects((await f.create()).resume({ id: 'test', permissions }), paused);
    assert.ok(!f.sent('turn/start'));
  }
  const f = fixture({ 'thread/resume': { ...result, sandbox: { ...sandbox, type: 'readOnly' } } });
  await assert.rejects((await f.create()).resume({ id: 'test', permissions, readOnly: true }), paused);
});

test('no model request on permission mismatch, malformed flags or attempted lab elevation', async () => {
  const f = fixture();
  const driver = await f.create();
  await assert.rejects(driver.open({ readOnly: 'false' }), paused);
  await assert.rejects(driver.open({ readOnly: true }), paused);
  await assert.rejects(driver.resume({ id: 'test', readOnly: true }), paused);
  assert.ok(!f.sent('turn/start'));
  const g = fixture({ 'thread/resume': { ...result, sandbox: { type: 'readOnly' } } });
  await assert.rejects((await g.create()).resume({ id: 'test', readOnly: false }), paused);
  assert.ok(!g.sent('turn/start'));
  const h = fixture();
  const lab = await h.create(true);
  await assert.rejects(lab.open({ readOnly: false }), paused);
  await assert.rejects(lab.resume({ id: 'test', readOnly: false }), paused);
  assert.equal(h.sent('thread/start').sandbox, 'read-only');
  assert.equal(h.sent('thread/resume').sandbox, 'read-only');
  assert.ok(!h.sent('turn/start'));
});

test('fail closed if the effective directory, policy, provider or sandbox is unsafe', async () => {
  for (const patch of [
    { cwd: cwd + '/elsewhere' }, { approvalPolicy: 'on-request' }, { modelProvider: 'proxy' },
    { sandbox: { type: 'dangerFullAccess' } },
    { sandbox: { type: 'workspaceWrite', networkAccess: true } },
    { sandbox: { type: 'workspaceWrite', writableRoots: ['extra'] } },
  ]) {
    const f = fixture({ 'thread/start': { ...result, ...patch } });
    const driver = await f.create();
    await assert.rejects(driver.open({ cwd }), paused);
    assert.ok(!f.sent('turn/start'));
  }
});

test('public stream, image input, same-turn controls and resume use the authorized session', async () => {
  const f = fixture();
  const driver = await f.create();
  await assert.rejects(driver.resume({ id: '', cwd }), paused);
  assert.ok(!f.sent('thread/start'));
  const session = await driver.open({ cwd, save: true });
  assert.ok(!Object.hasOwn(f.sent('thread/start').config, 'features.multi_agent'));
  assert.equal(f.sent('thread/start').sandbox, 'workspace-write');
  assert.equal(f.sent('thread/start').ephemeral, false);
  await assert.rejects(session.run('bad', f.emit, ['https://example.invalid']), /图片/);
  const image = 'data:image/png;base64,AA==';
  const turn = session.run('test', f.emit, [image]);
  assert.deepEqual(f.sent('turn/start').input, [{ type: 'text', text: 'test' }, { type: 'image', url: image }]);
  f.notify('turn/started', { turn: { id: 't' } });
  await session.steer('new');
  assert.equal(f.sent('turn/steer').expectedTurnId, 't');
  f.notify('item/completed', { item: { type: 'reasoning', text: 'private' } });
  f.notify('item/completed', { item: { type: 'commandExecution', status: 'completed', command: 'private' } });
  f.notify('item/completed', { turnId: 'wrong', item: { type: 'agentMessage', text: 'private' } });
  f.notify('item/completed', { item: { type: 'agentMessage', text: 'answer Bearer private' } });
  f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  assert.deepEqual(await turn, { status: 'completed', answer: 'answer [已隐藏]' });
  assert.deepEqual(f.events.map(e => e.kind), ['start', 'tool', 'message']);
  assert.doesNotMatch(JSON.stringify(f.events), /private/);
  const resumed = await driver.resume({ id: 'test', cwd });
  assert.equal(f.sent('thread/resume').threadId, session.id);
  const second = resumed.run('continue', f.emit);
  f.notify('turn/started', { turn: { id: 'next' } });
  await resumed.interrupt();
  assert.deepEqual(f.sent('turn/interrupt'), { threadId: 'test', turnId: 'next' });
  f.notify('turn/completed', { turn: { id: 'next', status: 'interrupted' } });
  assert.equal((await second).status, 'interrupted');
});

test('a dropped stream may reconnect inside the official client without replaying the turn', async () => {
  const f = fixture();
  const session = await (await f.create()).open();
  const turn = session.run('test', f.emit);
  f.notify('turn/started', { turn: { id: 't' } });
  f.notify('error', { willRetry: true, error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } });
  f.notify('turn/completed', { turn: { id: 't', status: 'completed' } });
  assert.equal((await turn).status, 'completed');
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1);
  assert.equal(f.sent('turn/interrupt'), undefined);
});

test('account, safety, limit and retry signals interrupt the turn and latch a pause', async () => {
  for (const [method, params] of [
    ['error', { willRetry: true, error: { message: 'private', codexErrorInfo: 'rateLimitExceeded' } }],
    ['error', { willRetry: true, error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } } }],
    ['error', { willRetry: false, error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } }],
    ['warning', { message: 'private account warning' }],
    ['guardianWarning', { message: 'private' }],
    ['account/updated', { authMode: 'apikey' }],
    ['account/rateLimits/updated', { rateLimits: { rateLimitReachedType: 'rate_limit_reached' } }],
  ]) {
    const f = fixture();
    const driver = await f.create();
    const session = await driver.open();
    const turn = session.run('test', f.emit);
    f.notify('turn/started', { turn: { id: 't' } });
    f.notify(method, params);
    await assert.rejects(turn, paused);
    assert.ok(f.sent('turn/interrupt'));
    await assert.rejects(session.run('try again', f.emit), paused);
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1);
    assert.doesNotMatch(JSON.stringify(f.events), /private/);
  }
});

test('shutdown interrupts active work before closing the transport', async () => {
  const f = fixture();
  const driver = await f.create();
  const session = await driver.open();
  const turn = session.run('long task', f.emit);
  f.notify('turn/started', { turn: { id: 't' } });
  await driver.close();
  await assert.rejects(turn, paused);
  assert.deepEqual(f.sent('turn/interrupt'), { threadId: 'test', turnId: 't' });
  assert.equal(f.calls.filter(c => c.method === 'turn/interrupt').length, 1);
  assert.equal(f.stopped(), true);
});

test('missing executable cleanly stops without leaking a private path', async () => {
  await assert.rejects(codex({ cwd, bin: cwd + '/private/nonexistent-codex' }), paused);
});
