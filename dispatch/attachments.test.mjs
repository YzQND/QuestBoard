import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { deliveryImages } from './attachments.mjs';
import { maxImageBytes } from '../src/images.mjs';

function fixture(t) {
  const temp = realpathSync.native(tmpdir());
  const base = mkdtempSync(join(temp, 'qb-evidence-'));
  const root = join(base, '游戏工程');
  mkdirSync(join(root, 'Saved', 'QA'), { recursive: true });
  t.after(() => {
    assert.equal(dirname(base), temp);
    assert.equal(realpathSync.native(base), base);
    rmSync(base, { recursive: true, force: true });
  });
  return { base, root };
}

test('PNG, JPEG and WebP evidence is optional, ordered, bounded and decoded', async t => {
  const { root } = fixture(t);
  assert.deepEqual(await deliveryImages(root), []);
  const img = sharp({ create: { width: 6, height: 4, channels: 3, background: 'green' } });
  const paths = [];
  const data = [];
  for (const [n, ext] of ['png', 'jpg', 'webp', 'PNG', 'jpeg', 'webp'].entries()) {
    const path = 'Saved/QA/相机 ' + n + '.' + ext;
    paths.push(n % 2 ? path.replaceAll('/', '\\') : path);
    data.push(await img.clone().toFormat(ext.toLowerCase()).toBuffer());
    writeFileSync(join(root, path), data.at(-1));
  }
  const saved = await deliveryImages(root, paths);
  assert.equal(saved.length, 6);
  assert.deepEqual(saved.map(i => i.data), data);
  assert.deepEqual(saved.map(i => i.mime), ['image/png','image/jpeg','image/webp','image/png','image/jpeg','image/webp']);
  assert.equal(saved[1].name, '相机 1.jpg');
  await assert.rejects(deliveryImages(root, [...paths, paths[0]]), /最多 6/);
  await assert.rejects(deliveryImages(root, [paths[0], paths[0]]), /重复/);
  for (const invalid of [null, {}, 'a.png', [1], [''], [{ path: paths[0] }]]) {
    await assert.rejects(deliveryImages(root, invalid), { status: 400 });
  }
  for (const invalid of [Buffer.alloc(0), Buffer.alloc(maxImageBytes + 1), Buffer.from('<svg/>'), data[0].subarray(0, 8)]) {
    writeFileSync(join(root, 'error.png'), invalid);
    await assert.rejects(deliveryImages(root, [paths[0], 'error.png']), /第 2 张交付图片无效/);
  }
});

test('attachment paths cannot escape, traverse links, use hidden metadata, or read unrelated formats', async t => {
  const { root, base } = fixture(t);
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } }).png().toBuffer();
  writeFileSync(join(base, 'outside.png'), png);
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git/something.png'), png);
  writeFileSync(join(root, 'same.txt'), png);
  writeFileSync(join(root, 'Saved/QA/inside.png'), png);
  linkSync(join(base, 'outside.png'), join(root, 'alias.png'));
  symlinkSync(join(root, 'Saved/QA'), join(root, 'shortcut'), 'junction');
  symlinkSync(root, join(base, 'other-root'), 'junction');
  for (const bad of ['../outside.png', '..\\outside.png', join(base, 'outside.png'), join(root, 'Saved/QA/inside.png'),
    win32.join('X:', win32.sep, 'a.png').replaceAll('\\', '/'), '//server/image.png', '.git/something.png', 'same.txt', 'alias.png', 'shortcut/inside.png',
    'file.png:stream.png', 'missing.png', 'https://example.invalid/image.png']) {
    await assert.rejects(deliveryImages(root, [bad]), { status: 400 });
  }
  await assert.rejects(deliveryImages(join(base, 'other-root'), ['Saved/QA/inside.png']), /工作区目录已变化/);
});
