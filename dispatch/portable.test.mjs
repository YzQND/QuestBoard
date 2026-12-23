import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { loadBuilders } from './main-build.mjs';
import { key, runtimePath, storedPath, versionPaths } from './paths.mjs';
import { loadValidators } from './validator.mjs';

// These sibling directory names exist only in memory. No game checkout is opened.
const home = resolve(import.meta.dirname, '../..');
const cwd = join(home, 'Portable Game');
const relative = '../Portable Game';
const area = join(home, '.qb-0123456789abcdef');

test('paths are anchored to the installed board and preserve external absolute paths', () => {
  assert.equal(storedPath(cwd), relative);
  assert.equal(runtimePath(relative), cwd);
  assert.equal(runtimePath(cwd), cwd);
  for (const outside of ['../../other', '../game/../../other', 'relative/to/process']) {
    assert.equal(runtimePath(outside), outside);
  }
  const external = resolve(home, '../external-tools/engine');
  assert.equal(storedPath(external), external);
  assert.equal(runtimePath(external), external);
});

test('delivery paths round-trip without rewriting source text, evidence or the input', () => {
  const archive = join(area, 'archive', 'job-5');
  const row = {
    cwd, task: { path: join(area, 'job-5'), name: 'branch' }, previous: { path: join(area, 'job-3') },
    verifyPath: join(area, 'verify'), recycle: { archive, copies: [{ archive, archived: 2 }] },
    summary: cwd, source: { description: archive }, evidence: { note: cwd }, files: ['Source/A.cpp'],
  };
  const original = structuredClone(row);
  const saved = versionPaths(row, storedPath);
  assert.deepEqual(row, original);
  assert.equal(saved.cwd, relative);
  assert.equal(saved.task.path, '../.qb-0123456789abcdef/job-5');
  assert.equal(saved.previous.path, '../.qb-0123456789abcdef/job-3');
  assert.equal(saved.verifyPath, '../.qb-0123456789abcdef/verify');
  assert.equal(saved.recycle.archive, '../.qb-0123456789abcdef/archive/job-5');
  assert.equal(saved.recycle.copies[0].archive, saved.recycle.archive);
  assert.equal(saved.summary, cwd);
  assert.deepEqual(saved.source, original.source);
  assert.deepEqual(saved.evidence, original.evidence);
  assert.deepEqual(versionPaths(saved, runtimePath), original);
});

test('relative job storage retains project isolation, checkout ownership and session lookup', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.createProject({ name: 'Portable' }).id;
  const other = store.createProject({ name: 'Other' }).id;
  const config = { provider: 'demo', mode: 'hybrid', engine: 'generic', isolated: true,
    model: '', cwd, kind: 'auto', dynamic: true, paths: [], ue: false };
  const ticket = store.create({ project, title: 'Portable', description: 'Test' }).id;
  store.control((q, tx) => {
    q.save(project, config);
    const space = q.versions.mode(project);
    q.save(project, config);
    assert.equal(q.versions.mode(project), space);
    assert.equal(q.settings(project).cwd, cwd);
    assert.equal(q.db.prepare('SELECT cwd FROM dispatch_settings').get().cwd, relative);
    assert.throws(() => q.save(other, { ...config, cwd: join(cwd, 'Nested') }), /嵌套|重复/);
    q.enqueue(tx.detail(ticket), config, tx.now);
    const [job] = q.current();
    assert.equal(q.db.prepare('SELECT cwd FROM jobs').get().cwd, relative);
    assert.equal(job.cwd, cwd);
    assert.equal(q.job(job.id).cwd, cwd);
    const data = () => JSON.parse(q.db.prepare('SELECT data FROM versions').get().data);
    assert.equal(data().cwd, relative);
    const task = { path: join(home, '.qb-' + space, 'job-' + job.id) };
    const v = q.versions.edit(q.versions.get(job.id), 'editing', { task }, tx.now);
    assert.equal(v.cwd, cwd);
    assert.equal(v.task.path, task.path);
    assert.equal(data().task.path, storedPath(task.path));
    assert.ok(q.versions.attached(task.path));
    tx.take(job);
    q.update(job, 'starting', '', tx.now);
    q.update(q.job(job.id), 'running', '', tx.now, 'test-session');
    const running = q.job(job.id);
    tx.finish(running, 'Delivered', 'Passed');
    q.update(running, 'review', '', tx.now);
    q.versions.edit(v, 'merged', {}, tx.now);
    q.versions.retired(task.path, tx.now);
    assert.equal(q.versions.get(job.id).retiredAt, tx.now);
  });
  store.action(ticket, 'reopen', { actor: 'Tester', text: 'Continue' });
  store.control(q => {
    assert.equal(q.previousDelivery(ticket, config)?.session, 'test-session');
    assert.equal(q.previousDelivery(ticket, { ...config, cwd: cwd + '-copy' }), undefined);
    // Pre-upgrade absolute rows must remain readable until the next migration.
    q.db.prepare('UPDATE jobs SET cwd=?').run(cwd);
    q.db.prepare('UPDATE dispatch_settings SET cwd=?').run(cwd);
    q.db.prepare("UPDATE versions SET data=json_set(data, '$.cwd', ?)").run(cwd);
    assert.equal(q.settings(project).cwd, cwd);
    assert.equal(q.versions.merged(project)[0].cwd, cwd);
    assert.equal(q.previousDelivery(ticket, config)?.session, 'test-session');
  });
});

test('build and validation configs resolve portable project keys but keep executable trust boundaries', t => {
  const temp = mkdtempSync(join(tmpdir(), 'qb-portable-'));
  const file = join(temp, 'config.json');
  t.after(() => { unlinkSync(file); rmdirSync(temp); });
  const entry = { project: relative, program: process.execPath };
  const write = rows => writeFileSync(file, JSON.stringify(rows));
  for (const load of [loadBuilders, loadValidators]) {
    write([{ ...entry, args: ['-Project=${project}/Demo.uproject', '-Log=${project}/Saved/Build.log', '-WaitMutex'] }]);
    const config = load(file).get(key(cwd));
    assert.equal(config.program, process.execPath);
    assert.deepEqual(config.args, [
      '-Project=' + join(cwd, 'Demo.uproject'), '-Log=' + join(cwd, 'Saved', 'Build.log'), '-WaitMutex',
    ]);
    write([{ ...entry, project: '../../outside' }]);
    assert.throws(() => load(file));
    write([{ ...entry, program: 'tool.exe' }]);
    assert.throws(() => load(file));
    write([entry, { ...entry, project: cwd }]);
    assert.throws(() => load(file));
  }
});
