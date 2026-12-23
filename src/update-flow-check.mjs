// Exercise the installed Windows app on a disposable board. Only GitHub's responses
// are fixtures. The browser, dependency install, file swap, DB and restarts are real.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { Store } from './store.mjs';
import { version } from './update.mjs';

if (process.platform !== 'win32') {
  console.log('Windows only');
  process.exit(0);
}
const tmp = mkdtempSync(join(tmpdir(), 'QB 更新 '));
const app = join(tmp, 'QuestBoard');
const external = process.argv.includes('--external');
const data = external ? join(tmp, '外部 数据') : join(app, 'data');
const game = join(tmp, 'Demo');
const dbPath = join(data, 'questboard.sqlite');
const source = resolve(import.meta.dirname, '..');
const build = join(tmp, 'package');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const file = path => readFileSync(path, 'utf8');
const write = (path, text) => writeFileSync(path, text);
const config = '{"acp":{}}';
const fixture = join(tmp, 'github.mjs');
const manifest = join(tmp, 'latest.json');
const publish = (v, fail) => {
  for (const name of ['package.json', 'package-lock.json']) {
    const pkg = JSON.parse(file(join(build, name)));
    pkg.version = v;
    if (pkg.packages) pkg.packages[''].version = v;
    write(join(build, name), JSON.stringify(pkg));
  }
  if (fail) {
    write(join(build, 'src/service.mjs'), `
      import { DatabaseSync } from 'node:sqlite';
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { runtime } from './runtime.mjs';
      const { dir } = runtime();
      const db = new DatabaseSync(join(dir, 'questboard.sqlite'));
      db.exec("UPDATE tickets SET title='broken'");
      db.close();
      writeFileSync(join(dir, 'runners.json'), 'invalid');
      writeFileSync(join(dir, 'builders.json'), 'invalid');
      writeFileSync(new URL('../failed-start', import.meta.url), 'ran');
      process.exit(1);
    `);
  }
  execFileSync('powershell.exe', ['-NoProfile', '-File', 'scripts/Release.ps1'],
    { cwd: build, windowsHide: true });
  const dir = join(build, 'dist');
  const output = join(dir, readdirSync(dir).sort().at(-1));
  const name = 'QuestBoard-v' + v + '.zip';
  for (const asset of [name, name + '.sha256']) cpSync(join(output, asset), join(tmp, asset));
  write(manifest, JSON.stringify({ tag_name: 'v' + v, body: '## 本地升级测试',
    assets: [name, name + '.sha256'].map(name => ({ name, digest: 'sha256:' + hash(readFileSync(join(tmp, name))) })) }));
};
const portProbe = createServer();
portProbe.listen(0, '127.0.0.1');
await once(portProbe, 'listening');
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const url = 'http://127.0.0.1:' + port;
const headers = { 'X-QuestBoard-Control': '1', 'Content-Type': 'application/json', origin: url };
const update = async (action = '', body) => {
  const r = await fetch(url + '/api/update' + action, { headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
  return { status: r.status, ...await r.json() };
};
const next = [1, 2].map(n => version.replace(/\d+$/, p => Number(p) + n));
const image = readFileSync(join(source, 'sample/gate.webp'));
let child, browser;
try {
  mkdirSync(game);
  mkdirSync(build);
  for (const path of ['.gitattributes', '.gitignore', 'LICENSE', 'README.md', 'README.en.md', 'package.json', 'package-lock.json',
    'QuestBoardForAgent.md', 'QuestBoardForProducer.md', 'Start-QuestBoard.cmd', 'agent.mjs', 'mcp.mjs',
    'src', 'lab', 'dispatch', 'docs', 'public', 'examples', 'runners', 'sample', 'scripts'])
    cpSync(join(source, path), join(build, path), { recursive: true });
  cpSync(build, app, { recursive: true });
  cpSync(join(source, 'node_modules'), join(app, 'node_modules'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: build, windowsHide: true });
  publish(next[0], false);
  write(fixture, `
    import {existsSync, readFileSync} from 'node:fs';
    if (process.argv[1]?.endsWith('server.mjs') && !process.send) {
      const stop = new URL('stop', import.meta.url);
      const timer = setInterval(() => {
        if (existsSync(stop)) {
          clearInterval(timer);
          process.emit('SIGINT');
        }
      }, 200);
      timer.unref();
    }
    const request = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      if (url === 'https://api.github.com/repos/YzQND/QuestBoard/releases/latest')
        return Promise.resolve(new Response(readFileSync(new URL('latest.json', import.meta.url))));
      if (String(url).startsWith('https://github.com/YzQND/QuestBoard/releases/download/'))
        return Promise.resolve(new Response(readFileSync(new URL(url.split('/').pop(), import.meta.url))));
      return request(url, opts);
    };
  `);
  mkdirSync(data);
  write(join(data, 'runners.json'), config);
  write(join(app, 'local-notes.txt'), 'keep');
  const board = new Store(dbPath);
  const project = board.createProject({ name: '保留的项目' }).id;
  board.control(q => q.save(project, { cwd: game, provider: 'codex', model: 'retained', mode: 'manual' }));
  const ticket = board.create({ project, title: '保留的需求', description: '示例',
    images: [{ name: 'gate.webp', mime: 'image/webp', data: image }] });
  board.action(ticket.id, 'comment', { actor: '制作人', text: '旧评论' });
  const { turn } = board.chats.begin({ project, provider: 'codex', model: 'test', effort: '', pure: false,
    actor: '制作人', prompt: '历史消息', inputs: { files: [{ name: 'notes.txt', text: '对话附件' }] }, images: [] }, Date.now());
  board.chats.finish(turn, '已收到', [], '');
  board.close();
  const attachment = join('chat-attachments', '1', readdirSync(join(data, 'chat-attachments', '1'))[0]);
  const validate = dir => {
    const db = new DatabaseSync(join(dir, 'questboard.sqlite'), { readOnly: true });
    try {
      const get = sql => Object.values(db.prepare(sql).get())[0];
      assert.equal(get('PRAGMA integrity_check'), 'ok');
      assert.equal(get('SELECT name FROM projects'), '保留的项目');
      assert.equal(get('SELECT title FROM tickets WHERE id=1'), '保留的需求');
      assert.equal(get("SELECT text FROM events WHERE action='comment'"), '旧评论');
      assert.equal(hash(get('SELECT data FROM images')), hash(image));
      assert.equal(get('SELECT answer FROM chat_turns'), '已收到');
      assert.equal(get('SELECT model FROM dispatch_settings'), 'retained');
    } finally { db.close(); }
    assert.equal(file(join(dir, 'runners.json')), config);
    assert.equal(existsSync(join(dir, 'builders.json')), false);
    assert.equal(file(join(dir, attachment)), '对话附件');
    assert.equal(JSON.parse(file(join(dir, 'update-settings.json'))).auto, false);
  };
  const env = { ...process.env, QUESTBOARD_PORT: String(port), QUESTBOARD_DATA: data, QUESTBOARD_NO_OPEN: '1' };
  delete env.QUESTBOARD_ADAPTERS;
  env.NODE_OPTIONS = '--import=' + pathToFileURL(fixture).href;
  const options = { cwd: app, env, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] };
  child = external ? spawn('cmd.exe', ['/d', '/c', 'Start-QuestBoard.cmd'], options)
    : spawn(process.execPath, ['src/server.mjs'], options);
  for (let n = 0; n < 100 && !await update().catch(() => null); n++) await delay(150);
  assert.equal((await update()).version, version);
  assert.equal((await fetch(url + '/api/update')).status, 403);
  assert.equal((await fetch(url + '/api/update/install', {
    method: 'POST', headers: { ...headers, origin: 'http://example.invalid' }, body: '{}',
  })).status, 403);
  assert.equal((await update('/settings', { auto: false })).auto, false);
  assert.equal((await update('/check', { automatic: true })).latest, null);
  assert.equal((await update('/check', {})).latest.version, next[0]);
  assert.equal((await update('/install', { version: 'invalid' })).status, 409);
  const action = async (name, args) => (await fetch(url + '/api/tickets/1/' + name, {
    method: 'POST', headers, body: JSON.stringify({ actor: '制作人', ...args }),
  })).json();
  const claim = await action('claim');
  assert.ok(claim.token);
  assert.equal((await update('/install', { version: next[0] })).status, 409);
  await action('release', { token: claim.token });
  const zip = join(tmp, 'QuestBoard-v' + next[0] + '.zip');
  const bytes = readFileSync(zip);
  write(zip, 'broken download');
  assert.equal((await update('/install', { version: next[0] })).status, 502);
  assert.equal((await update()).installing, false);
  assert.equal(existsSync(join(app, '.questboard-backups')), false);
  validate(data);
  write(zip, bytes);
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  await page.goto(url);
  for (const [i, v] of next.entries()) {
    if (i) {
      publish(v, true);
      await page.click('#version');
      await page.click('#update-check');
    } else await page.click('#version.available');
    await page.click('#update-install:enabled');
    const response = page.waitForResponse(r => r.url().endsWith('/update/install'), { timeout: 180000 });
    const idle = createConnection(port, '127.0.0.1');
    idle.on('error', error => assert.equal(error.code, 'ECONNRESET'));
    await page.click('#update-confirm');
    const result = await response;
    const { id, error } = await result.json();
    assert.ok(id, error);
    await page.waitForEvent('load', { timeout: 90000 });
    assert.ok(idle.destroyed);
    await page.waitForSelector('#version');
    const state = await update();
    assert.equal(state.result.id, id);
    assert.equal(state.result.ok, !i);
    assert.equal(state.version, next[0]);
    assert.equal(state.auto, false);
    assert.equal(file(join(app, 'local-notes.txt')), 'keep');
    assert.equal(JSON.parse(file(join(app, 'package.json'))).version, next[0]);
    if (i) assert.ok(existsSync(join(app, 'failed-start')));
    validate(data);
    validate(join(state.result.backup, 'data'));
    if (!i) assert.equal(JSON.parse(file(join(state.result.backup, 'program/package.json'))).version, version);
    assert.equal((await (await fetch(url + '/api/tickets/1')).json()).title, ticket.title);
    console.log(i ? 'Rollback' : 'Upgrade', 'OK: version, backups, tickets, images, comments, chat, attachments and settings.');
  }
} finally {
  await browser?.close();
  write(join(tmp, 'stop'), '');
  if (child && child.exitCode === null && !child.signalCode) await once(child, 'exit');
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}
