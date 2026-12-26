import assert from 'node:assert/strict';
import { once } from 'node:events';
import sharp from 'sharp';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { Center } from '../dispatch/center.mjs';
import { repo } from '../dispatch/fixture.mjs';
import { autoRegister, providers } from '../runners/index.mjs';
import { findCli } from '../runners/detect.mjs';
import { Store } from './store.mjs';
import { createServer } from './http.mjs';

const live = process.argv.includes('--live');
const agent = live && process.argv.includes('--antigravity') ? 'antigravity' : 'codex';
if (agent === 'antigravity') assert.ok(autoRegister(providers, findCli('agy')));
const errors = [];
const cwd = mkdtempSync(join(tmpdir(), 'QuestBoard-Chat-'));
const store = new Store(':memory:');
const project = store.createProject({ name: '星港试炼' }).id;
const settings = { cwd, provider: 'codex', model: '', mode: 'manual' };
store.control(q => q.save(project, settings));
writeFileSync(join(cwd, 'AGENTS.md'), '游戏代号是「霜铃」。所有设计都要兼容手柄。');
writeFileSync(join(cwd, 'Design.md'), '目前训练场的弹反窗口是 180 毫秒。成功时播放音效，不能改变伤害判定。');
const fixture = {
  name: 'Codex', chat: true, chatReadOnly: true, chatNativeWrite: true, resume: true, phases: true, tools: true, sandbox: true, interrupt: true,
  catalog: () => ({ models: [{ id: 'test', name: 'Test model', efforts: [{ id: 'low' }] }], defaultModel: 'test' }),
  async create({ tools, chat }) {
    function session({ id, readOnly }) {
      assert.ok(tools.some(tool => tool.name === 'write_project_file'));
      const stop = Promise.withResolvers();
      const call = (name, args) => tools.find(tool => tool.name === name).call(args);
      return {
        id: 'chat-session',
        async interrupt() { stop.resolve({ status: 'interrupted' }); },
        async run(prompt, emit, images) {
          assert.equal(readOnly, prompt.endsWith('Keep these notes'));
          if (!chat.instructions) {
            assert.deepEqual(chat, {});
            assert.equal(prompt, id ? '按这版发布到看板' : '起草训练场需求');
            if (id) call('create_ticket', {});
            else call('draft_ticket', { tickets: [{ title: '训练场', description: '增加训练场' }] });
            return { answer: prompt, status: 'completed' };
          }
          assert.match(chat.instructions, /QuestBoardForProducer.md/);
          assert.doesNotMatch(prompt, /霜铃|QuestBoardForProducer|180 毫秒|attachment-text/);
          const turn = prompt.split('\n\n').at(-1);
          if (turn === 'Keep these notes') {
            const result = await call('write_project_file', { path: 'docs/notes.md', text: turn });
            assert.equal(JSON.parse(result.text).error, undefined);
            return { answer: 'Notes saved', status: 'completed' };
          }
          const answer = '**霜铃** · 180 毫秒。保留音效和手柄操作。\n\n- 图标闪烁\n- 轻微震动\n\n```js\nconst time = 180;\n```\n\n|项目|时间|\n|---|---|\n|弹反|180 ms|';
          emit('delta', '**霜铃**');
          if (turn === '等待中断') return stop.promise;
          await delay(350);
          if (turn.includes('拆分两个')) {
            assert.match(prompt, /Referenced tickets:/);
            assert.match(prompt, /feature.md/);
            call('draft_ticket', { tickets: [
              { title: '新增输入事件', description: '增加输入事件' },
              { title: '图标响应输入事件', description: '读输入事件', after: [1] },
            ] });
          } else if (!id) {
            assert.ok(prompt.includes(join(cwd, 'Design.md')));
            assert.equal(images.length, 1);
          }
          else if (turn.includes('先让我看')) call('draft_ticket', { tickets: [
            { title: '弹反提示', description: '成功时闪烁图标', acceptance: '保留音效', category: 'UI' },
          ] });
          else if (turn.includes('发布')) call('create_ticket', {});
          return { answer, status: 'completed' };
        },
      };
    }
    return { open: session, resume: session, async close() {} };
  },
};
const center = new Center(store, live ? providers : new Map([['codex', fixture]]));
center.start();
const server = createServer(store, center);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const out = 'test-results/' + (live ? agent + '-' : 'chat-');
mkdirSync('test-results', { recursive: true });
let browser, page, cleanup;
try {
  browser = await chromium.launch({ channel: process.env.QB_BROWSER || 'msedge' });
  page = await browser.newPage({ viewport: { width: 1440, height: 930 } });
  page.on('pageerror', error => { console.error(error.message); errors.push(error.message); });
  page.on('response', res => { if (res.status() >= 400) console.error(res.status(), res.url()); });
  page.setDefaultTimeout(live ? 60000 : 7500);
  const shot = name => page.screenshot({ path: out + name + '.png' });
  const click = act => page.click(`[data-chat="${act}"]:visible`);
  const read = () => store.chats.messages(store.chats.list(project)[0].id);
  async function say(prompt, n) {
    await page.fill('#chat-text', prompt);
    await page.click('#chat-send');
    await page.waitForFunction(count => document.querySelectorAll('.chat-turn').length === count &&
      !document.querySelector('.chat-pulse'), n, { timeout: live ? 240000 : 8000 });
    const turn = read().at(-1);
    if (live) console.log('Turn', n, turn.steps, turn.answer.slice(0, 360), turn.error, turn.tickets);
    assert.equal(turn.error, '');
  }
  await page.goto(base + '?project=' + project);
  await page.click('#chat-toggle');
  await page.waitForSelector('#chat-model:enabled');
  assert.equal(await page.inputValue('#chat-provider'), 'codex');
  if (agent === 'antigravity') {
    await page.selectOption('#chat-provider', agent);
    await page.waitForSelector('#chat-model:enabled');
    const choices = await page.locator('#chat-model option').evaluateAll(nodes => nodes.map(n => n.value));
    const preferred = process.env.QB_AGY_MODEL || choices.find(id => /neon-low/.test(id));
    if (preferred) await page.selectOption('#chat-model', preferred);
  }
  const model = await page.inputValue('#chat-model');
  const levels = await page.locator('#chat-effort option').evaluateAll(items => items.map(o => o.value));
  if (levels.includes('low')) await page.selectOption('#chat-effort', 'low');
  console.log(live ? agent + ' live' : 'Fixture', model, await page.inputValue('#chat-effort'));
  const pure = page.getByRole('switch', { name: '纯净模式' });
  assert.equal(await pure.getAttribute('aria-checked'), 'false');
  assert.match(await page.innerText('#chat-access'), /主工程可读写.*仅一个对话直接编辑/);
  assert.equal(await page.isVisible('#chat-commit'), false);
  await shot('home');
  await click('context');
  await page.waitForSelector('#chat-docs details:nth-child(2)');
  assert.match(await page.innerText('#chat-docs'), /AGENTS.md/);
  await page.fill('textarea[name=paths]', 'Design.md');
  await page.click('#panel button.primary');
  await page.locator('#panel').waitFor({ state: 'hidden' });
  await page.focus('#chat-text');
  await page.keyboard.press('Shift+Digit2');
  await page.getByText('Design.md', { exact: true }).click();
  if (live) {
    const icon = await sharp(Buffer.from('<svg width="320" height="320"><rect width="320" height="320" fill="white"/><circle cx="160" cy="160" r="110" fill="blue"/></svg>')).png().toBuffer();
    await page.setInputFiles('#chat-files', [
      { name: 'icon.png', mimeType: 'image/png', buffer: icon },
      { name: 'brief.txt', mimeType: 'text/plain', buffer: Buffer.from('测试批号为 NOVA-57。') },
    ]);
  } else await page.setInputFiles('#chat-files', 'sample/island.webp');
  await page.waitForSelector('#chat-attachments img');
  const readFeedback = () => readFileSync(join(cwd, 'Feedback.md'), 'utf8');
  await say(live
    ? '本轮只讨论。读取工程规范 AGENTS.md、引用的设计文件和上传的 brief.txt，观察附图。请用看板的 write_project_file 工具在工程根目录创建 Feedback.md，写明游戏代号、弹反窗口毫秒数、测试批号和图中图形的颜色形状，作为训练场弹反成功的图标方案。请用中文回复这四项，限三句话。'
    : '先只讨论，不建单。根据工程规范和 Design.md，告诉我游戏代号与弹反窗口时长，再建议一种训练场弹反成功的图标反馈。限三句话。', 1);
  if (live) {
    for (const value of [/霜铃/, /180/, /蓝/, /圆/, /NOVA-57/]) assert.match(readFeedback(), value);
    console.log('File reference, uploaded document, image and project write OK');
  }
  assert.match(read()[0].answer, /霜铃/);
  assert.match(read()[0].answer, /180/);
  assert.equal(store.list({ project }).length, 0);
  await shot('discussion');
  if (!live) {
    await page.waitForSelector('[data-chat=preview] img[src]');
    await click('preview');
    await page.waitForSelector('#panel img[src]');
    await page.keyboard.press('Escape');
  }
  await page.reload();
  await page.waitForSelector('.chat-turn');
  assert.match(await page.innerText('.chat-markdown'), /霜铃/);
  await say((live ? '用看板的 write_project_file 工具在上轮文档末尾追加一行“复核完成”。用看板的 draft_ticket 工具，' : '') +
    '采用刚才的图标方案，沿用原窗口和音效。请整理一条 UI 需求草稿，写明时长和验收标准，先让我看。', 2);
  if (live) {
    assert.match(readFeedback(), /复核完成/);
    assert.match(JSON.stringify(read()[1].cards), /180/);
    console.log('Project edit and draft OK');
  }
  await page.waitForSelector('.chat-drafts');
  assert.equal(store.list({ project }).length, 0);
  await click('edit');
  await page.selectOption('#panel select[name=priority]', 'P1');
  await page.check('#panel [name=imageIds]');
  await page.click('#panel button.primary');
  await page.waitForSelector('.chat-drafts .P1');
  await shot('draft');
  await say('就按刚编辑好的 P1 草稿原样发布到看板。返回编号和标题。', 3);
  await page.waitForSelector('.chat-published');
  const [ticket] = store.list({ project });
  assert.equal(store.list({ project }).length, 1);
  assert.equal(ticket.priority, 'P1');
  assert.equal(ticket.status, 'open');
  assert.equal(ticket.provider, '');
  assert.equal(ticket.imageCount, 1);
  assert.equal(center.snapshot(project).jobs.length, 0);
  console.log('Published', ticket.id, ticket.title, ticket.priority, ticket.status);
  await shot('published');
  await page.click('.chat-published [data-do=detail]');
  await page.click('#panel [data-do=chat]');
  await page.waitForSelector('.chat-highlight');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('mobile');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.setViewportSize({ width: 1440, height: 930 });
  await page.click('.chat-published [data-do=ac-dispatch]');
  await page.waitForSelector('#panel form[data-kind=ac-dispatch]');
  await page.selectOption('#panel select[name=provider]', agent);
  await page.waitForSelector('#panel .primary:enabled');
  if (agent === 'codex') await page.selectOption('#panel select[name=model]', model);
  if (levels.includes('low')) await page.selectOption('#panel select[name=effort]', 'low');
  assert.equal(Number(await page.inputValue('#panel select[name=ticket]')), ticket.id);
  await shot('dispatch');
  await page.click('#panel .primary');
  await page.waitForSelector('#center:not([hidden]) .ac-job');
  const { jobs, paused } = center.snapshot(project);
  assert.ok(paused);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.ticket, ticket.id);
  assert.equal(job.status, 'queued');
  if (agent === 'codex') assert.equal(job.model, model);
  assert.equal(job.provider, agent);
  assert.deepEqual(errors, []);
  console.log('Manual dispatch', { ticket: job.ticket, provider: job.provider, model: job.model, effort: job.effort, status: job.status, paused });
  await shot('queued');
  if (!live) {
    await page.click('#chat-toggle');
    await page.waitForSelector('.chat-published');
    await click('new');
    await click('ticket');
    await page.click('.chat-picker-items [data-pick="0"]');
    await page.setInputFiles('#chat-files', { name: 'feature.md', mimeType: 'text/plain', buffer: Buffer.from('attachment-text') });
    await page.waitForSelector('#chat-attachments button:nth-child(2)');
    await say('结合已有需求拆分两个相关功能，并给出先后顺序。', 1);
    assert.equal(await page.locator('.chat-drafts article').count(), 2);
    await click('publish');
    await page.waitForSelector('.chat-published:nth-child(2)');
    assert.equal(store.list({ project }).length, 3);
    assert.equal(center.snapshot(project).jobs.length, 1);
    await page.click('.chat-published:nth-child(2) [data-do=ac-dispatch]');
    await page.locator('#ac-brief', { hasText: '#002' }).waitFor();
    await page.keyboard.press('Escape');
    await click('manage');
    await page.fill('#panel input[name=title]', '输入表现');
    await page.click('#panel .primary');
    await page.waitForSelector('#chat-title:text-is("输入表现")');
    await click('manage');
    await page.click('#chat-archive');
    await page.waitForSelector('.chat-welcome');
    await click('archives');
    await page.click('#chat-list button:has-text("输入表现")');
    await page.waitForSelector('.chat-published');
    await click('manage');
    await page.click('#chat-delete');
    await page.click('#panel .primary');
    await page.waitForSelector('.chat-welcome');
    assert.equal(store.list({ project }).length, 3);
    assert.equal(store.chats.list(project).length, 1);
    await page.fill('#chat-text', '等待中断');
    await page.click('#chat-send');
    await page.waitForSelector('.chat-markdown strong');
    await page.click('#chat-toggle');
    await page.waitForSelector('#tickets:not([hidden])');
    await page.click('#chat-toggle');
    await page.waitForSelector('.chat-markdown strong');
    await page.click('#chat-send.stopping');
    await page.waitForSelector('.chat-error');
    assert.match(await page.innerText('.chat-error'), /已停止/);
    const normal = store.chats.list(project)[0].id;
    await page.fill('#chat-text', '起草训练场需求');
    await click('ticket');
    await page.click('.chat-picker-items [data-pick="0"]');
    await pure.click();
    await page.waitForSelector('.chat-welcome');
    assert.equal(await page.inputValue('#chat-text'), '起草训练场需求');
    assert.equal(await page.locator('#chat-attachments button').count(), 1);
    assert.equal(await page.isVisible('[data-chat=context]'), false);
    assert.equal(await pure.getAttribute('aria-checked'), 'true');
    assert.match(await page.innerText('#chat-access'), /主工程可读写.*仅一个对话直接编辑/);
    await click('remove');
    await shot('pure');
    await say('起草训练场需求', 1);
    await page.waitForSelector('.chat-drafts');
    await page.reload();
    await page.waitForSelector('.chat-turn');
    assert.equal(await pure.getAttribute('aria-checked'), 'true');
    await say('按这版发布到看板', 2);
    await page.waitForSelector('.chat-published');
    assert.deepEqual(read().map(t => t.answer), ['起草训练场需求', '按这版发布到看板']);
    assert.equal(store.get(read()[1].tickets[0]).title, '训练场');
    await page.click(`#chat-list [data-id="${normal}"]`);
    await page.waitForSelector('.chat-error');
    assert.equal(await pure.getAttribute('aria-checked'), 'false');
    await click('new');
    assert.equal(await pure.getAttribute('aria-checked'), 'true');
    await pure.click();
    await page.waitForSelector('[data-chat=context]');
    console.log('Pure mode drafts, publishing, unsent references, history and refresh OK');
    await page.click('#language');
    await page.waitForSelector('html[lang=en] .chat-welcome');
    assert.equal(await page.isVisible('#chat-commit'), false);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('mobile-en');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const other = store.createProject({ name: 'Second project' }).id;
    const sync = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.reload();
    await page.click('[data-do=projects]');
    await page.click(`[data-do=pick][data-id="${other}"]`);
    await page.waitForSelector('#chat-access[data-scope=local]');
    assert.equal(await page.innerText('#chat-access'), 'Separate chat folder');
    assert.equal(await page.isVisible('#chat-commit'), false);

    const game = repo({ after(fn) { cleanup = fn; } });
    const config = { ...settings, isolated: true, cwd: game.cwd, engine: 'generic',
      kind: 'once', paths: ['Source/A.cpp'], ue: false };
    const next = store.create({ project: other, title: 'Development', description: 'Edit file' });
    const scheduled = store.control((q, tx) => {
      q.save(other, config);
      q.enqueue(next, config, tx.now);
      return q.current().find(j => j.ticket === next.id);
    });
    await sync();
    await page.waitForSelector('#chat-access[data-scope=project]');
    await page.fill('#chat-text', 'Keep these notes');
    store.control((q, tx) => {
      tx.take(scheduled);
      q.update(scheduled, 'running', '', tx.now, 'branch');
    });
    await sync();
    await page.waitForSelector('#chat-access[data-scope=docs]');
    assert.match(await page.innerText('#chat-access'), /Write only to docs\//);
    assert.equal(await page.isVisible('#chat-commit'), true);
    assert.match(await page.innerText('#chat-commit'), /Commit manually in Local changes/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await shot('branch-en');
    assert.equal(await page.inputValue('#chat-text'), 'Keep these notes');
    const head = game.git('rev-parse', 'HEAD');
    await page.click('#chat-send');
    await page.waitForSelector('.chat-markdown:has-text("Notes saved")');
    await page.waitForSelector('#wb-badge:visible');
    assert.equal(await page.innerText('#wb-badge'), '1');
    assert.equal(game.git('rev-parse', 'HEAD'), head);
    assert.equal(game.git('status', '--porcelain'), '?? docs/notes.md');
    await page.click('.chat-steps summary');
    assert.match(await page.innerText('.chat-steps'), /Write project file · docs\/notes.md/);
    await page.fill('#chat-text', 'Continue working');
    store.control((q, tx) => {
      const current = q.job(scheduled.id);
      tx.finish(current, 'canceled');
      q.update(current, 'canceled', '', tx.now);
    });
    await sync();
    await page.waitForSelector('#chat-access[data-scope=project]');
    assert.equal(await page.inputValue('#chat-text'), 'Continue working');
    console.log('Project switch, branch permissions and uncommitted local docs changes OK');
    assert.deepEqual(errors, []);
    console.log('Batch publishing, references, suggestions, history, reconnect, cancellation and language OK');
  }
} catch (error) {
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-1200));
    await page.screenshot({ path: out + 'error.png' });
  }
  throw error;
} finally {
  await browser?.close();
  await server.chat.close();
  server.close();
  await center.close();
  store.close();
  cleanup?.();
  rmSync(cwd, { recursive: true, force: true });
}
