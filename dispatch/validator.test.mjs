import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadValidators, validateBuild } from './validator.mjs';
import { key } from './resources.mjs';

test('validator only runs administrator config and checks the exact checkout and minimum test set', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qb-validate-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const config = join(dir, 'validators.json');
  const v = { verifyPath: dir, ticket: 7, plan: { candidate: 'b'.repeat(40), target: 'a'.repeat(40) } };
  const entry = { project: dir, program: process.execPath, args: ['-e', 'process.exit(0)'], auto: true, minPassed: 4 };
  const set = value => writeFileSync(config, '\uFEFF' + JSON.stringify(value));
  assert.equal(loadValidators(config).size, 0);
  for (const invalid of [{ program: 'relative.exe' }, { args: 'shell' }, { minPassed: -1 }, { auto: 1 },
    { timeoutSeconds: 0 }, { timeoutSeconds: 1.2 }, { timeoutSeconds: 2147484 }]) {
    set([{ ...entry, ...invalid }]);
    assert.throws(() => loadValidators(config), /无效/);
  }
  set([entry, entry]);
  assert.throws(() => loadValidators(config), /无效/);
  set([entry]);
  const validator = loadValidators(config).get(key(dir));
  assert.equal(validator.auto, true);
  assert.equal(validator.timeoutSeconds, 1800);
  assert.equal((await validateBuild(validator, v)).code, 2);
  const check = (overrides, exit = 0) => validateBuild({ ...validator, args: ['-e', [
    'const { QB_CANDIDATE: candidate, QB_TARGET: target, QB_TICKET: ticket, QB_VERIFY_DIR: directory } = process.env;',
    "if (directory !== process.cwd() || target !== 'a'.repeat(40) || ticket !== '7') process.exit(7);",
    "console.log('QB_RESULT=' + JSON.stringify({ candidate, directory, passed: 4, skipped: 0, failed: 0, ...",
    JSON.stringify(overrides), '}));', 'process.exitCode = ' + exit + ';',
  ].join('\n')] }, v);
  for (const bad of [{ skipped: 1 }, { failed: 1 }, { candidate: 'wrong' }, { directory: 'wrong' }, { passed: 3 }]) {
    assert.equal((await check(bad)).code, 2);
  }
  assert.equal((await check({})).code, 0);
  assert.equal((await check({ failed: 1 }, 42)).code, 42);
  assert.equal((await check({}, 1)).code, 1);
  await assert.rejects(validateBuild({ ...validator, program: join(dir, 'missing-validator') }, v), /启动失败/);
});

test('a timed out validator stops its processes before releasing the verification lane', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qb-timeout-'));
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));
  const config = join(dir, 'validators.json');
  // Inheriting stdout keeps the parent pipe open as long as the child lives.
  const slow = "require('node:fs').writeFileSync('started','');setTimeout(()=>{},15000)";
  const program = "require('node:child_process').spawn(process.execPath,['-e'," + JSON.stringify(slow) +
    "],{stdio:'inherit',windowsHide:true})";
  writeFileSync(config, JSON.stringify([{ project: dir, program: process.execPath,
    args: ['-e', program], timeoutSeconds: 2 }]));
  const v = { verifyPath: dir, ticket: 7, plan: { candidate: 'a'.repeat(40), target: 'b'.repeat(40) } };
  const validator = loadValidators(config).get(key(dir));
  assert.equal(validator.timeoutSeconds, 2);
  await assert.rejects(validateBuild(validator, v), e => e.validatorStopped && !e.validatorUncertain && /超时/.test(e.message));
  assert.ok(existsSync(join(dir, 'started')));
});
