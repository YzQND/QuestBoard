import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { Center } from './center.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), 'qb-standards-'));
  const db = join(cwd, 'test.sqlite');
  const store = new Store(db);
  const project = store.createProject({ name: '隔离项目' }).id;
  const center = new Center(store, new Map([['test', { name: 'Test', phases: true, resume: true }]]));
  t.after(async () => {
    await center.close();
    store.close();
    rmSync(cwd, { recursive: true });
  });
  const send = (action, options = {}) => center.command('/api/center/' + action, { project, ...options });
  const save = standardsDir => send('settings', { provider: 'test', mode: 'hybrid', cwd, standardsDir });
  const ticket = store.create({ project, category: '场景美术', title: '草甸', description: '夏季' });
  const dispatch = standards => send('dispatch', { ticket: ticket.id, revision: ticket.revision, kind: 'auto', standards });
  const snapshot = () => center.snapshot(project);
  return { send, save, dispatch, cwd, db, project, snapshot, store };
}

test('preview and discover only usable, uniquely named Markdown files under a project directory', async t => {
  const { cwd, save, send, snapshot } = fixture(t);
  assert.deepEqual(await send('standards'), { standards: [], warning: '' });
  await save();
  assert.equal(snapshot().settings.standardsDir, 'docs/standards');
  assert.deepEqual((await send('standards')).standards, []);
  const root = join(cwd, '制作 资料');
  mkdirSync(root);
  mkdirSync(join(root, '子目录'));
  for (const name of ['地编.md', '场景美术制作标准.md', 'UI.MD', '自定义.md', '子目录/测试.md', '图.png', '.hidden.md']) {
    writeFileSync(join(root, name), '不应出现在目录清单中的正文');
  }
  writeFileSync(join(root, '动画.md'), '');
  const preview = await send('standards', { cwd, standardsDir: '制作 资料' });
  assert.deepEqual(preview.standards.map(s => s.name).sort(), ['UI', '地编', '场景美术', '自定义']);
  assert.doesNotMatch(JSON.stringify(preview), /正文/);
  assert.ok(preview.warning);
  assert.deepEqual((await send('standards')).standards, []);
  await save('./制作 资料/');
  assert.equal(snapshot().settings.standardsDir, '制作 资料');
  assert.deepEqual(await send('standards'), preview);
  writeFileSync(join(root, '地编制作标准.md'), '同名冲突');
  const duplicate = await send('standards');
  assert.match(duplicate.warning, /同名/);
  assert.ok(!duplicate.standards.some(s => s.name === '地编'));
  for (const path of ['../bad', cwd, '制作 资料/UI.MD', 'dir\nname']) {
    await assert.rejects(save(path), { status: 400 });
  }
});

test('dispatch validates the complete choice, persists it, and rejects a changed standard before claiming', async t => {
  const { cwd, db, project, save, send, dispatch, snapshot, store } = fixture(t);
  const dir = join(cwd, 'docs', 'standards');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, '场景美术制作标准.md');
  writeFileSync(path, '草地');
  await save();
  const { standards: [art] } = await send('standards');
  assert.equal(art.path, 'docs/standards/场景美术制作标准.md');
  for (const bad of [null, {}, [null], [art, art], [{ ...art, name: '错误' }], [{ ...art, path: '../x.md' }]]) {
    await assert.rejects(dispatch(bad), /制作标准/);
  }
  writeFileSync(path, '草地与花林');
  await assert.rejects(dispatch([art]), /制作标准已变化/);
  assert.equal(snapshot().jobs.length, 0);
  const { standards } = await send('standards');
  await dispatch(standards);
  const reopened = new Store(db);
  try {
    assert.deepEqual(new Center(reopened).snapshot(project).jobs[0].standards, standards);
  } finally { reopened.close(); }
  renameSync(path, path + '.old');
  await send('start');
  const [job] = snapshot().jobs;
  assert.equal(job.status, 'failed');
  assert.match(job.reason, /场景美术/);
  assert.equal(store.get(job.ticket).status, 'open');
});

test('a linked file or directory cannot substitute for a selected standard', async t => {
  const { cwd, save, send, dispatch, snapshot } = fixture(t);
  const dir = join(cwd, 'docs');
  mkdirSync(dir);
  writeFileSync(join(dir, 'UI.md'), '界面');
  writeFileSync(join(cwd, 'other.md'), '临时文件');
  linkSync(join(cwd, 'other.md'), join(dir, '动画.md'));
  await save('docs');
  const { standards } = await send('standards');
  assert.deepEqual(standards.map(s => s.name), ['UI']);
  await dispatch(standards);
  const replaced = join(cwd, 'old');
  renameSync(dir, replaced);
  symlinkSync(replaced, dir, 'junction');
  await assert.rejects(send('standards'), { status: 400 });
  await send('start');
  assert.equal(snapshot().jobs[0].status, 'failed');
});
