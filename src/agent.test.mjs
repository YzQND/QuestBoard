import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const script = fileURLToPath(new URL('../agent.mjs', import.meta.url));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// Exercise real process arguments, environment variables, JSON streams and file I/O.
async function cli(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (handler) return handler(req, res);
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        method: req.method,
        url: req.url,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null,
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = {
    ...process.env,
    QUESTBOARD_NEXT_PORT: String(server.address().port),
    QUESTBOARD_URL: `http://127.0.0.1:${server.address().port}/`,
    QUESTBOARD_ACTOR: '场景 Agent',
    QUESTBOARD_TOKEN: 'secret',
  };
  return async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, ...args], { env });
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  };
}

test('project filters preserve special characters and only active actions send tokens', async (t) => {
  const run = await cli(t);
  const list = await run('list', '--project', '2', '--q', 'A&B #界面', '--status', 'open');
  assert.equal(list.method, 'GET');
  const url = new URL(list.url, 'http://localhost');
  assert.equal(url.pathname, '/api/tickets');
  assert.deepEqual(Object.fromEntries(url.searchParams), { project: '2', q: 'A&B #界面', status: 'open' });
  assert.deepEqual(await run('claim-next', '--project', '2', '--category', '动画'), {
    method: 'POST',
    url: '/api/claim-next',
    body: { project: 2, actor: '场景 Agent', category: '动画' },
  });
  assert.deepEqual(
    await run('submit', '9', '--text', '修复', '--verification', '已测试', '--actor', 'test'),
    {
      method: 'POST',
      url: '/api/tickets/9/submit',
      body: { actor: 'test', token: 'secret', text: '修复', verification: '已测试' },
    },
  );
});

test('listing provider capabilities and assigning or clearing a ticket does not send a lease', async t => {
  const run = await cli(t);
  assert.deepEqual(await run('providers'), { method: 'GET', url: '/api/providers', body: null });
  const created = await run('create', '--project', '1', '--provider', 'mcp.art', '--title', 'Art', '--description', 'Sketch');
  assert.deepEqual(created.body, { project: 1, title: 'Art', description: 'Sketch', creator: '场景 Agent', provider: 'mcp.art' });
  const edited = await run('edit', '1', '--revision', '2', '--provider', '');
  assert.deepEqual(edited.body, { actor: '场景 Agent', revision: 2, provider: '' });
});

test('multiple attachments and safe downloads with spaces and Unicode in paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'questboard 临时 '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, '色彩 1.png');
  const output = join(dir, '色彩 2.png');
  await writeFile(input, png, 'base64');
  const run = await cli(t);
  const reopened = await run('reopen', '9', '--text', '请对比湖面', '--revision', '4', '--image', input);
  assert.equal(reopened.url, '/api/tickets/9/reopen');
  assert.deepEqual(reopened.body, { actor: '场景 Agent', revision: 4, text: '请对比湖面',
    images: [{ name: '色彩 1.png', data: png }] });
  const result = await run(
    'create',
    '--project',
    '2',
    '--title',
    '对比',
    '--description',
    '重绘',
    '--image',
    input,
    '--image',
    input,
  );
  assert.deepEqual(result.body, {
    project: 2,
    creator: '场景 Agent',
    title: '对比',
    description: '重绘',
    images: Array(2).fill({ name: '色彩 1.png', data: png }),
  });
  const download = await cli(t, (req, res) => {
    if (req.url !== '/api/images/8') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from(png, 'base64'));
  });
  await download('image', '8', '--out', output);
  assert.equal(await readFile(output, 'base64'), png);
  await writeFile(output, '保留内容');
  await assert.rejects(download('image', '8', '--out', output), (e) =>
    /EEXIST/.test(JSON.parse(e.stderr).error),
  );
  assert.equal(await readFile(output, 'utf8'), '保留内容');
});

test('null claims and conflicts are distinguishable without parsing human text', async (t) => {
  const run = await cli(t, (req, res) => {
    if (req.url === '/api/claim-next') return res.end('null');
    res.writeHead(409).end(JSON.stringify({ error: '已被领取' }));
  });
  assert.equal(await run('claim-next', '--project', '4'), null);
  await assert.rejects(run('claim', '9'), (e) => {
    assert.equal(e.code, 1);
    assert.equal(e.stdout, '');
    assert.deepEqual(JSON.parse(e.stderr), { error: '已被领取', status: 409 });
    return true;
  });
});

test('editing passes a numeric revision and requires an explicit version', async (t) => {
  const run = await cli(t);
  await assert.rejects(run('edit', '3', '--title', '变更'), (e) =>
    JSON.parse(e.stderr).error.includes('--revision'),
  );
  assert.deepEqual(await run('edit', '3', '--revision', '4', '--title', '变更'), {
    method: 'POST',
    url: '/api/tickets/3/edit',
    body: { actor: '场景 Agent', revision: 4, title: '变更' },
  });
  assert.deepEqual(await run('edit', '3', '--revision', '5', '--reopen-reason', '修正遮挡'), {
    method: 'POST',
    url: '/api/tickets/3/edit',
    body: { actor: '场景 Agent', revision: 5, reopenReason: '修正遮挡' },
  });
  await assert.rejects(run('accept', '3'), /--revision/);
  await assert.rejects(run('reopen', '3', '--text', '再次调整'), /--revision/);
  assert.deepEqual(await run('accept', '3', '--revision', '7'), {
    method: 'POST',
    url: '/api/tickets/3/accept',
    body: { actor: '场景 Agent', revision: 7 },
  });
  await assert.rejects(run('delete', '3'), /--revision/);
  assert.deepEqual(await run('delete', '3', '--revision', '6'), {
    method: 'POST',
    url: '/api/tickets/3/delete',
    body: { actor: '场景 Agent', revision: 6 },
  });
});
