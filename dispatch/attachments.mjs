import { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { imageFromBytes, maxImageBytes, maxImages } from '../src/images.mjs';
import { ensure } from './queue.mjs';
import { key, scopes } from './resources.mjs';

// The driver has closed. Read only explicitly named images from the same
// checkout it used. Don't fall back to other checkouts or external paths.
async function readImage(cwd, path) {
  const file = join(cwd, path);
  const before = lstatSync(file, { bigint: true });
  ensure(before.isFile() && before.nlink === 1n, '请选择工作区内的普通图片文件', 400);
  ensure(before.size > 0n && before.size <= maxImageBytes, '图片须非空且不超过 8 MiB', 400);
  const unchanged = stat => stat.isFile() && stat.nlink === 1n && stat.dev === before.dev &&
    stat.ino === before.ino && stat.size === before.size && stat.ctimeNs === before.ctimeNs &&
    stat.mtimeNs === before.mtimeNs;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const changed = '图片或所在目录已变化，请重新核对';
  let data;
  try {
    ensure(unchanged(await handle.stat({ bigint: true })) &&
      !relative(file, realpathSync.native(file)), changed, 400);
    // Bound memory even if an external process grows the file as we read it.
    data = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      ensure(bytesRead, changed, 400);
      offset += bytesRead;
    }
    ensure(unchanged(await handle.stat({ bigint: true })) &&
      unchanged(lstatSync(file, { bigint: true })) && !relative(file, realpathSync.native(file)), changed, 400);
  } finally {
    await handle.close();
  }
  return imageFromBytes(basename(path), data);
}

export async function deliveryImages(cwd, paths = []) {
  ensure(Array.isArray(paths) && paths.length <= maxImages, '交付 images 应为最多 6 个工作区相对图片路径', 400);
  const images = [], seen = new Set();
  for (const input of paths) {
    try {
      ensure(!relative(cwd, realpathSync.native(cwd)), '工作区目录已变化', 400);
      const [path] = scopes(cwd, [input]);
      ensure(!/(^|\/)\./.test(path) && /\.(png|jpe?g|webp)$/i.test(path),
        '仅支持工作区非隐藏目录下的 PNG、JPEG 或 WebP 文件', 400);
      ensure(!seen.has(key(path)), '重复的图片路径', 400);
      seen.add(key(path));
      images.push(await readImage(cwd, path));
    } catch (error) {
      const reason = error.status ? error.message : '文件不存在、无法读取或正在变化';
      ensure(false, '第 ' + (images.length + 1) + ' 张交付图片无效。' + reason +
        '。请核对 images 中的相对路径后继续交付。', 400);
    }
  }
  return images;
}
