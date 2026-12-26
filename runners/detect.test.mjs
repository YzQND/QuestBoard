import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { findCli } from './detect.mjs';
import { autoRegister, providers } from './index.mjs';

test('CLI discovery skips relative paths and finds executable files', () => {
  assert.equal(findCli('node', { PATH: '.' }), undefined);
  assert.equal(findCli('node', { PATH: dirname(process.execPath) }), process.execPath);
});

test('automatic ACP registration is optional and respects manual overrides', () => {
  const local = new Map(providers);
  assert.equal(autoRegister(local, undefined), false);
  assert.equal(local.has('antigravity'), false);
  assert.equal(autoRegister(local, process.execPath), true);
  assert.equal(local.get('antigravity').limit, undefined);
  assert.equal(local.get('antigravity').resume, true);
  const manual = { name: 'Custom' };
  local.set('antigravity', manual);
  assert.equal(autoRegister(local, process.execPath), false);
  assert.equal(local.get('antigravity'), manual);
  assert.equal(providers.has('antigravity'), false);
});
