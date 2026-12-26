import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import test from 'node:test';
import sharp from 'sharp';
import { createServer } from './http.mjs';
import { Store } from './store.mjs';

async function setup(t) {
  const store = new Store(':memory:');
  const server = createServer(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  async function api(path, body, status = 200) {
    const response = await fetch(
      url + '/api/' + path,
      body && {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: url },
        body: JSON.stringify(body),
      },
    );
    const result = await response.json();
    assert.equal(response.status, status, result?.error);
    if (status >= 400) assert.ok(result.error);
    return result;
  }
  return { url, api };
}

test('concurrent claim-next, progress, submit with evidence, acceptance', async (t) => {
  const { api, url } = await setup(t);
  const { id: project } = await api('projects', { name: '原型' });
  const ref = await sharp({ create: { width: 1200, height: 600, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
  const image = { name: '概念图.png', data: ref.toString('base64') };
  const ticket = await api('tickets', { project, title: '远景', description: '增加层次', images: [image] });
  const path = 'tickets/' + ticket.id;
  const responses = await Promise.all(
    Array.from({ length: 16 }, (_, i) => api('claim-next', { project, actor: 'Bot-' + i })),
  );
  const winners = responses.filter(Boolean);
  assert.equal(winners.length, 1);
  const [{ token, agent: actor }] = winners;
  assert.ok(token);
  assert.equal((await api(path)).token, undefined);
  await api(path + '/claim', { actor: 'Bot' }, 409);
  await api(path + '/submit', { actor, text: '越权' }, 403);
  await api(path + '/progress', { actor, token, text: '调整光照' });
  const result = await api(path + '/submit', {
    actor,
    token,
    text: '已完成',
    verification: '实机截图',
    images: [image],
  });
  assert.equal(result.status, 'review');
  assert.equal(result.verification, '实机截图');
  const src = url + '/api/images/' + result.events.at(-1).images[0].id;
  const original = await fetch(src);
  assert.equal(original.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), ref);
  const thumb = await fetch(src + '?thumb=1');
  const { format, width, height } = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
  assert.deepEqual([format, width, height], ['webp', 800, 400]);
  await api(path + '/accept', { actor: '验收人' }, 400);
  await api(path + '/accept', { actor: '验收人', revision: result.revision - 1 }, 409);
  await api(path + '/accept', { actor: '验收人', revision: result.revision });
  await api(path + '/reopen', { actor: '验收人', text: '旧表单' }, 400);
  await api(path + '/reopen', { actor: '验收人', text: '旧表单', revision: result.revision }, 409);
  const done = await api('tickets?project=' + project + '&status=done&q=远景');
  assert.deepEqual(
    done.map((item) => item.id),
    [ticket.id],
  );
});

test('invalid attachments cannot leave partial tickets or comments', async (t) => {
  const { api } = await setup(t);
  const { id: project } = await api('projects', { name: '测试' });
  const body = { project, title: '说明', description: '附图' };
  const image = { name: '伪装.png', data: Buffer.from('<svg/>').toString('base64') };
  await api('tickets', { ...body, images: [image] }, 400);
  await api('tickets', { ...body, images: Array(7).fill(image) }, 400);
  const header = Buffer.from('89504e470d0a1a0a', 'hex');
  await api('tickets', { ...body, images: [{ ...image, data: header.toString('base64') }] }, 400);
  assert.deepEqual(await api('tickets?project=' + project), []);
  const { id } = await api('tickets', body);
  await api('tickets/' + id + '/comment', { actor: 'A', images: [{ ...image, data: '!!!!' }] }, 400);
  assert.equal((await api('tickets/' + id)).commentCount, 0);
  await api('images/1234', undefined, 404);
  const webp = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'green' } })
    .webp()
    .toBuffer();
  const safe = await api('tickets', {
    ...body,
    images: [{ name: 'concept.cmd', data: webp.toString('base64') }],
  });
  assert.equal(safe.images[0].name, 'concept.cmd.webp');
});

test('board polling skips unchanged data but sees new comments', async (t) => {
  const { api, url } = await setup(t);
  const { id: project } = await api('projects', { name: '轮询' });
  const { id } = await api('tickets', { project, title: '地图', description: '检查任务标记' });
  const path = url + '/api/tickets?project=' + project;
  const initial = await fetch(path);
  await initial.json();
  const headers = { 'If-None-Match': initial.headers.get('ETag') };
  assert.equal((await fetch(path, { headers })).status, 304);
  await api('tickets/' + id + '/comment', { actor: 'Lee', text: '有一个标记偏移' });
  const changed = await fetch(path, { headers });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json())[0].commentCount, 1);
});

test('deleting an open ticket invalidates polling, links and already cached thumbnails', async t => {
  const { api, url } = await setup(t);
  const { id: project } = await api('projects', { name: '清理' });
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer();
  const images = [{ name: '图片.png', data: image.toString('base64') }];
  const actor = '制作人';
  const body = { project, title: '待删除', description: '未派发', images };
  const ticket = await api('tickets', body);
  const path = 'tickets/' + ticket.id;
  const { revision, events } = await api(path + '/comment', { actor, text: '补充', images });
  const ids = [ticket.images[0].id, events.at(-1).images[0].id];
  for (const id of ids) {
    const cached = await fetch(url + '/api/images/' + id + '?thumb=1');
    assert.equal(cached.status, 200);
    await cached.arrayBuffer();
  }
  const board = url + '/api/tickets?project=' + project;
  const initial = await fetch(board);
  await initial.json();
  const headers = { 'If-None-Match': initial.headers.get('ETag') };
  await api(path + '/delete', { actor, revision: ticket.revision }, 409);
  await api(path + '/delete', { actor, revision });
  await api(path, undefined, 404);
  for (const id of ids) {
    await api('images/' + id, undefined, 404);
    await api('images/' + id + '?thumb=1', undefined, 404);
  }
  const replacement = await api('tickets', body);
  assert.notEqual(replacement.id, ticket.id);
  const changed = await fetch(board, { headers });
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json()).map(t => t.id), [replacement.id]);
});

test('restrict access to the local app, its public files and JSON requests', async (t) => {
  const { api, url } = await setup(t);
  assert.deepEqual(await api('health'), { app: 'QuestBoard' });
  const [remote] = await once(get(url, { headers: { Host: 'example.org' } }), 'response');
  remote.resume();
  assert.equal(remote.statusCode, 403);
  const post = { method: 'POST', body: '{"name":"test"}' };
  const headers = { Origin: 'https://example.org', 'Content-Type': 'application/json' };
  assert.equal((await fetch(url + '/api/projects', { ...post, headers })).status, 403);
  assert.equal((await fetch(url + '/api/projects', post)).status, 415);
  assert.deepEqual(await api('projects'), []);
  for (const path of ['/store.mjs', '/../store.mjs', '/..%5Cstore.mjs', '/api/no-such-route']) {
    assert.equal((await fetch(url + path)).status, 404);
  }
  const script = await fetch(url + '/lucide.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-security-policy'), /default-src 'self'/);
  await script.arrayBuffer();
});
