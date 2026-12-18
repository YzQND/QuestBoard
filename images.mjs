import sharp from 'sharp';

export const maxImages = 6;
export const maxImageBytes = 8 * 1024 * 1024;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

// Uploaded files and Agent evidence use the same limits and actual image decoder.
export async function imageFromBytes(name, bytes) {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 255 ||
    /[\\/\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(name)
  ) {
    fail(400, '图片文件名无效');
  }
  if (!bytes.length) fail(400, '图片内容为空');
  if (bytes.length > maxImageBytes) fail(413, '每张图片不能超过 8 MiB');
  // Keep unrelated decoders (SVG, PDF, etc.) out of the upload path.
  const format =
    bytes.toString('hex', 0, 8) === '89504e470d0a1a0a'
      ? 'png'
      : bytes.toString('hex', 0, 3) === 'ffd8ff'
        ? 'jpeg'
        : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
          ? 'webp'
          : null;
  if (!format) fail(400, '仅支持 PNG、JPEG 和 WebP 图片');
  try {
    // Decode before committing. A correct header alone doesn't make a valid image.
    await sharp(bytes, { limitInputPixels: 36_000_000 }).resize(1, 1).toBuffer();
  } catch {
    fail(400, '无法解码图片，请检查文件是否完整且不超过 3600 万像素');
  }
  const extension = name.split('.').pop().toLowerCase();
  const safeName =
    name.includes('.') && MIME[extension] === MIME[format] ? name : name.slice(0, 248) + '.' + format;
  return { name: safeName, mime: MIME[format], data: bytes };
}
