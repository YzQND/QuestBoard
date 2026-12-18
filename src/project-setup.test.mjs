import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Center } from '../dispatch/center.mjs';
import { chooseProjectFolder } from './project-setup.mjs';
import { Store } from './store.mjs';

const fresh = { mode: 'new', name: '云桥', engine: 'Godot 4', genre: '横版冒险', idea: '用跳跃收集云朵。' };

function fixture(t, providers = new Map()) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'qb-setup-'));
  const cwd = join(dir, '空岛 & Coast');
  mkdirSync(cwd);
  const db = join(dir, 'board.sqlite');
  const store = new Store(db);
  const center = new Center(store, providers);
  t.after(async () => {
    await center.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const setup = body => center.command('/api/center/project-setup', body);
  return { db, cwd, center, store, setup };
}

test('a new project gets one persistent, editable setup ticket without starting a provider', async t => {
  const { setup, cwd, store, center, db } = fixture(t, new Map([['fake', {
    name: 'Offline',
    catalog() { assert.fail('creating a project must not read a model catalog'); },
    create() { assert.fail('creating a project must not dispatch'); },
  }]]));
  const result = await setup({ ...fresh, cwd, creator: '主创', mode: 'new', provider: 'other', isolated: true });
  assert.deepEqual(result, { id: 1, name: fresh.name, cwd, ticket: 1 });
  const { settings, jobs } = center.snapshot(result.id);
  assert.deepEqual(jobs, []);
  assert.equal(settings.mode, 'manual');
  assert.equal(settings.provider, 'fake');
  assert.equal(settings.cwd, cwd);
  assert.equal(settings.standardsDir, 'docs/standards');
  assert.equal(settings.isolated, false);
  const [row] = store.list({ project: result.id });
  assert.equal(row.kind, 'setup');
  assert.equal(row.lang, 'zh');
  assert.equal(row.priority, 'P0');
  assert.equal(row.status, 'open');
  assert.equal(row.creator, '主创');
  assert.equal(row.category, '程序');
  for (const key of ['engine', 'genre', 'idea']) assert.ok(row.description.includes(fresh[key]));
  for (const phrase of ['AGENTS.md', 'docs/standards/', 'docs/design.md', '程序.md', '场景美术.md', '测试.md']) {
    assert.ok(row.description.includes(phrase));
  }
  assert.ok(!JSON.stringify(row).includes(cwd));
  assert.deepEqual(readdirSync(cwd), []);
  store.action(row.id, 'edit', { actor: '主创', title: '原型准备', revision: row.revision });
  const reopened = new Store(db);
  try {
    assert.equal(reopened.get(row.id).kind, 'setup');
    assert.equal(reopened.get(row.id).title, '原型准备');
    assert.equal(reopened.claimNext({ project: result.id, actor: 'Worker' }).kind, 'setup');
  } finally {
    reopened.close();
  }
});

test('English setup works without a folder or model and regular ticket creation cannot forge its kind', async t => {
  const { setup, store, center } = fixture(t);
  const { id, ticket } = await setup({ mode: 'new', name: 'Sky', genre: 'RPG', engine: 'Unity', lang: 'en' });
  assert.equal(center.snapshot(id).settings.cwd, '');
  const task = store.get(ticket);
  assert.equal(task.lang, 'en');
  assert.match(task.description, /Programming\.md/);
  assert.match(task.description, /Environment Art\.md/);
  assert.match(task.description, /QA\.md/);
  assert.match(task.acceptance, /engine/);
  assert.doesNotMatch(task.title + task.description + task.acceptance, /[\p{Script=Han}]/u);
  const normal = store.create({ project: id, title: 'Normal', description: 'Task', kind: 'setup' });
  assert.equal(normal.kind, undefined);
  assert.equal(store.action(normal.id, 'edit', {
    actor: 'Tester', revision: normal.revision, kind: 'setup', title: task.title,
  }).kind, undefined);
});

test('one existing folder supplies the project name and is linked without altering its files or creating work', async t => {
  const { setup, store, center, cwd } = fixture(t);
  const standards = join(cwd, 'docs', 'standards');
  mkdirSync(standards, { recursive: true });
  writeFileSync(join(standards, '程序.md'), '# Conventions');
  const info = await setup({ mode: 'existing', cwd });
  assert.deepEqual(info, { id: 1, name: '空岛 & Coast', ticket: null, cwd });
  assert.equal(center.snapshot(info.id).settings.cwd, cwd);
  assert.deepEqual(store.list({ project: info.id }), []);
  const docs = await center.command('/api/center/standards', { project: info.id });
  assert.equal(docs.standards[0].path, 'docs/standards/程序.md');
  assert.deepEqual(readdirSync(cwd), ['docs']);
  assert.equal(readFileSync(join(standards, '程序.md'), 'utf8'), '# Conventions');
  await assert.rejects(setup({ mode: 'existing', name: 'Another', cwd, lang: 'en' }), /already linked/);
  assert.equal(store.projects().length, 1);
});

test('bad input, nonempty targets and failed ticket writes leave no project or binding behind', async t => {
  const { setup, store, cwd } = fixture(t);
  for (const body of [
    { mode: 'existing' }, { mode: 'existing', cwd: 'relative' }, { mode: 'existing', cwd: import.meta.dirname },
    { ...fresh, name: '' }, { ...fresh, engine: '  ' }, { ...fresh, genre: [] }, { ...fresh, mode: 'bad' },
    { ...fresh, idea: 'a'.repeat(1001) }, { ...fresh, cwd: join(cwd, 'missing') },
  ]) await assert.rejects(setup(body), { status: 400 });
  writeFileSync(join(cwd, '.hidden'), 'mine');
  await assert.rejects(setup({ ...fresh, cwd, lang: 'en' }), /empty folder/);
  assert.equal(readFileSync(join(cwd, '.hidden'), 'utf8'), 'mine');
  assert.throws(() => store.setupProject({
    name: 'Rollback', settings: { cwd, provider: '', mode: 'manual', model: '' }, lang: 'zh', task: {},
  }), { status: 400 });
  assert.deepEqual(store.projects(), []);
  const result = await setup({ mode: 'existing', cwd, name: 'Rollback' });
  assert.equal(result.name, 'Rollback');
  await assert.rejects(setup({ ...fresh, name: 'rollback', lang: 'en' }), /name is taken/);
  assert.equal(store.projects().length, 1);
});

test('the folder dialog serializes requests, handles cancellation and allows retry after failure', async () => {
  const pending = Promise.withResolvers();
  const opening = chooseProjectFolder('zh', () => pending.promise);
  await assert.rejects(chooseProjectFolder('en', () => assert.fail()), { status: 409 });
  pending.resolve('');
  assert.deepEqual(await opening, { cwd: '' });
  await assert.rejects(chooseProjectFolder('zh', () => { throw new Error('private details'); }), /手动填写/);
  assert.deepEqual(await chooseProjectFolder('en', () => 'folder'), { cwd: 'folder' });
});

test('an explicitly dispatched setup ticket reaches an offline worker and comes back for review', async t => {
  const calls = [];
  const provider = {
    name: 'Offline',
    async create({ cwd, tools }) {
      const read = tools.find(tool => tool.name === 'questboard_read');
      return {
        open: () => ({ id: 'local-test', async run(prompt) {
          const task = JSON.parse((await read.call({})).text);
          calls.push({ cwd, task, prompt });
          if (!task.grant.readOnly && task.grant.paths.includes('docs')) {
            mkdirSync(join(cwd, 'docs', 'standards'), { recursive: true });
            writeFileSync(join(cwd, 'docs', 'standards', 'Programming.md'), '# Prototype checks');
          }
          return { status: 'completed', answer: JSON.stringify({
            status: 'review', result: 'Offline setup fixture', verification: 'Tested handoff only', files: [],
          }) };
        } }),
        async close() {},
      };
    },
  };
  const { store, center, setup, cwd } = fixture(t, new Map([['stub', provider]]));
  center.start();
  const { id, ticket } = await setup({ ...fresh, cwd, lang: 'en' });
  const command = (action, body = {}) => center.command('/api/center/' + action, { project: id, ...body });
  await command('dispatch', { ticket, revision: store.get(ticket).revision, kind: 'once', paths: ['docs'], ue: false });
  assert.equal(calls.length, 0);
  await command('start');
  const until = Date.now() + 7000;
  while (store.get(ticket).status !== 'review' && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(calls.length, 1);
  const [turn] = calls;
  assert.equal(turn.cwd, cwd);
  assert.match(turn.prompt, /Initialize the game project/);
  assert.match(turn.prompt, /questboard_read/);
  assert.match(turn.task.description, /Godot 4/);
  assert.equal(turn.task.project.engine, 'Godot 4');
  assert.equal(turn.task.project.engineProfile, 'godot');
  assert.equal(turn.task.grant.editor, turn.task.grant.ue);
  assert.equal(store.get(ticket).status, 'review');
  assert.equal(store.get(ticket).kind, 'setup');
  const { standards } = await command('standards');
  assert.equal(standards[0].path, 'docs/standards/Programming.md');
});
