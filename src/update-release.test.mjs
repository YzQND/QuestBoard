import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { latestRelease, prepareRelease } from './update-release.mjs';

const repo = 'YzQND/QuestBoard';
const tag = 'v1.10.0';
const zip = 'QuestBoard-' + tag + '.zip';
const base = 'https://github.com/' + repo + '/releases/download/' + tag + '/';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function github(bytes, overrides = {}) {
  const sum = hash(bytes).toUpperCase() + '  ' + zip + '\r\n';
  const assets = [zip, zip + '.sha256'].map((name, i) => ({
    name, digest: 'sha256:' + hash(i ? sum : bytes), browser_download_url: 'https://example.invalid/custom',
  }));
  return async url => {
    if (url === 'https://api.github.com/repos/' + repo + '/releases/latest')
      return Response.json({ tag_name: tag, body: '更新内容', assets, ...overrides });
    if (url === base + zip) return new Response(bytes);
    if (url === base + zip + '.sha256') return new Response(sum);
    throw new Error('Unexpected download ' + url);
  };
}

test('updates compare stable versions numerically and use only the official release page', async () => {
  const release = await latestRelease('1.9.0', github('zip'));
  assert.equal(release.available, true);
  assert.equal(release.version, '1.10.0');
  assert.equal(release.url, 'https://github.com/' + repo + '/releases/tag/' + tag);
  assert.equal(release.notes, '更新内容');
  for (const version of ['1.10.0', '1.10.1', '2.0.0']) {
    assert.equal((await latestRelease(version, github('zip'))).available, false);
  }
  for (const data of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.10.0-beta' }, { tag_name: '../latest' }]) {
    await assert.rejects(latestRelease('1.0.0', github('zip', data)), /正式版本/);
  }
  await assert.rejects(latestRelease('1.0.0', async () => new Response('<html>')), { status: 502, message: '未找到有效的正式版本' });
  await assert.rejects(latestRelease('1.0.0', async () => new Response('', { status: 403 })), /GitHub/);
});

test('rate limits fall back to the official latest release redirect and still require a matching sidecar', async () => {
  const latest = 'https://github.com/' + repo + '/releases/latest';
  const fallback = (status, location) => async (url, options) => {
    if (url.startsWith('https://api.github.com/')) return new Response(null, { status });
    assert.equal(url, latest);
    assert.equal(options.method, 'HEAD');
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location } });
  };
  for (const status of [403, 429]) {
    const release = await latestRelease('1.2.0', fallback(status, 'https://github.com/' + repo + '/releases/tag/v1.3.0'));
    assert.equal(release.version, '1.3.0');
    assert.equal(release.available, true);
    assert.equal(release.notes, '');
    await assert.rejects(prepareRelease(release, '', async () => new Response('missing')), /校验失败/);
  }
  await assert.rejects(latestRelease('1.2.0', fallback(403, 'https://example.org/releases/tag/v1.3.0')), /GitHub/);
  await assert.rejects(latestRelease('1.2.0', fallback(403, 'https://github.com/' + repo + '/releases/tag/v1.3.0-rc.1')), /正式版本/);
});

test('missing assets, wrong checksum or GitHub digest stop before extraction', async () => {
  const request = github('original');
  const release = await latestRelease('1.2.0', request);
  const [asset, sum] = release.assets;
  await assert.rejects(prepareRelease({ ...release, assets: [asset] }, '', request), /附件不完整/);
  await assert.rejects(prepareRelease(release, '', github('other')), /校验失败/);
  const plain = { ...release, assets: [{ name: asset.name }, { name: sum.name }] };
  await assert.rejects(prepareRelease(plain, '', url => url.endsWith('.zip') ? new Response('other') : request(url)), /校验失败/);
  await assert.rejects(prepareRelease(plain, '', url => url.endsWith('.sha256')
    ? new Response(hash('original') + '  other.zip') : request(url)), /校验失败/);
});

function packageZip(t, extra) {
  const dir = mkdtempSync(join(tmpdir(), 'qb 更新 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Small local dependencies exercise npm ci without a registry or install hooks.
  const dependencies = { sharp: 'file:src', lucide: 'file:public', 'markdown-it': 'file:lab' };
  const scripts = { preinstall: 'exit 1' };
  const pkg = { name: 'questboard', version: tag.slice(1), dependencies, scripts };
  const packages = { '': pkg };
  const entries = { 'package.json': JSON.stringify(pkg) };
  for (const [name, ref] of Object.entries(dependencies)) {
    const path = ref.slice(5);
    packages['node_modules/' + name] = { resolved: ref, version: '1.0.0' };
    entries[path + '/package.json'] = JSON.stringify({ name, version: '1.0.0', scripts });
    entries[path + '/index.js'] = 'module.exports = true';
  }
  entries['package-lock.json'] = JSON.stringify({ lockfileVersion: 3, packages });
  for (const name of [
    'Start-QuestBoard.cmd', 'QuestBoardForProducer.md',
    'src/server.mjs', 'src/service.mjs', 'src/update-host.mjs', 'src/update.mjs', 'src/update-release.mjs', 'src/chat.mjs',
    'public/index.html', 'public/board.js', 'public/update.js', 'public/button-help.js',
    'public/chat.js', 'public/chat-input.js', 'public/chat-view.js', 'public/chat.css',
  ]) entries[name] = '';
  writeFileSync(join(dir, 'entries.json'), JSON.stringify({ ...entries, ...extra }));
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::Open('test.zip', 'Create')
    $entries = Get-Content -LiteralPath 'entries.json' -Raw -Encoding utf8 | ConvertFrom-Json
    foreach ($entry in $entries.PSObject.Properties) {
      $writer = [IO.StreamWriter]::new($zip.CreateEntry('QuestBoard/' + $entry.Name).Open())
      $writer.Write($entry.Value)
      $writer.Dispose()
    }
    $zip.Dispose()`], { cwd: dir, windowsHide: true });
  return { dir, request: github(readFileSync(join(dir, 'test.zip'))) };
}

test('Windows prepares the local dependencies in staging and ignores installation scripts', { skip: process.platform !== 'win32' }, async t => {
  const { dir, request } = packageZip(t);
  const app = await prepareRelease(await latestRelease('1.2.0', request), dir, request);
  assert.equal(app, join(dir, 'QuestBoard'));
  assert.ok(existsSync(join(app, 'node_modules/sharp/index.js')));
});

test('Windows rejects traversal, bundled local data and mismatched versions', { skip: process.platform !== 'win32' }, async t => {
  for (const entry of [{ '../escaped.txt': 'bad' }, { 'data/questboard.sqlite': '' }, { 'package.json': '{}' }]) {
    const { dir, request } = packageZip(t, entry);
    await assert.rejects(prepareRelease(await latestRelease('1.2.0', request), dir, request), /不完整或版本不匹配/);
    assert.ok(!existsSync(join(dir, 'escaped.txt')));
    assert.ok(!existsSync(join(dir, 'QuestBoard/node_modules')));
  }
});
