import { readFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import sharp from 'sharp';
import { Chat } from './chat.mjs';
import { imageFromBytes, maxImages, maxImageBytes } from './images.mjs';

const MB = 1024 * 1024;
const MAX_BODY = 65 * MB; // Six 8 MiB images after base64 expansion, plus text.
const MIME = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
};

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function send(res, mime, data) {
  res.setHeader('Content-Type', mime);
  res.end(data);
}

function json(res, value) {
  send(res, 'application/json; charset=utf-8', JSON.stringify(value));
}

async function decodeImage(input) {
  const { name, data } = input ?? {};
  if (typeof data !== 'string' || !data) fail(400, '图片内容为空');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > maxImageBytes) fail(413, '每张图片不能超过 8 MiB');
  if (bytes.toString('base64') !== data) fail(400, '图片的 Base64 编码无效');
  return imageFromBytes(name, bytes);
}

async function readBody(req) {
  const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') fail(415, '请使用 application/json 发送请求');
  if (Number(req.headers['content-length']) > MAX_BODY) fail(413, '请求过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) fail(413, '请求过大');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, '无法解析 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, '请传入 JSON 对象');
  if (body.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.length > maxImages) fail(400, '单次最多上传 6 张图片');
    for (const [i, item] of body.images.entries()) body.images[i] = await decodeImage(item);
  }
  return body;
}

async function staticFile(res, path, profile) {
  if (path === '/') path = '/index.html';
  if (!/^\/(?:[\w-]+\/)*[\w.-]+\.[a-z0-9]+$/.test(path)) fail(404, '找不到资源');
  const extension = path.split('.').pop();
  if (!Object.hasOwn(MIME, extension)) fail(404, '找不到资源');
  const file = path === '/lucide.js' ? '../node_modules/lucide/dist/umd/lucide.min.js'
    : path === '/markdown-it.js' ? '../node_modules/markdown-it/dist/browser/markdown-it.umd.min.js'
    : '../public' + path;
  try {
    const data = await readFile(new URL(file, import.meta.url));
    if (profile && path === '/index.html') {
      const attrs = `data-guide="${encodeURIComponent(profile.guide)}" data-preview="${!!profile.preview}" data-demo="${!!profile.demo}"${profile.update ? ' data-update="true"' : ''}`;
      return send(res, MIME.html, Buffer.from(data.toString().replace('<body>', '<body ' + attrs + '>')));
    }
    send(res, MIME[extension], data);
  } catch (error) {
    if (error.code === 'ENOENT') fail(404, '找不到资源');
    throw error;
  }
}

export function createServer(store, center = null, profile) {
  // Image rows are immutable. Cache a bounded number of thumbnail promises so
  // simultaneous viewers can share a single resize, even before it finishes.
  const thumbnails = new Map();
  async function image(res, id, thumb) {
    // Recheck visibility on cache hits without loading the original image again.
    const cached = thumb && thumbnails.get(id);
    const { data, mime } = store.image(id, { metadataOnly: !!cached });
    if (!thumb) return send(res, mime, data);
    if (!cached) {
      if (thumbnails.size >= 64) thumbnails.delete(thumbnails.keys().next().value);
      const resize = sharp(data)
        .autoOrient()
        .resize(800, 500, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 85 })
        .toBuffer();
      thumbnails.set(id, resize);
    }
    send(res, MIME.webp, await thumbnails.get(id));
  }

  const chat = center?.providers && !profile?.demo ? new Chat(store, center.providers, () => center.wake()) : null;
  const server = httpServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; " +
        "base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'",
    );
    try {
      const { host, origin } = req.headers;
      const port = req.socket.localPort === 80 ? '' : ':' + req.socket.localPort;
      if (host !== '127.0.0.1' + port && host !== 'localhost' + port) fail(403, '仅允许本机访问');
      if (origin !== undefined && origin !== 'http://' + host) fail(403, '不允许跨域请求');
      if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\'))
        fail(400, '路径无效');
      const { pathname: path, searchParams } = new URL(req.url, 'http://' + host);
      const update = profile?.update;
      const updating = update && (path === '/api/update' || path.startsWith('/api/update/'));
      const readRequest = async () => {
        const body = await readBody(req);
        if (update?.draining) fail(409, '正在更新，请稍后再试');
        return body;
      };
      if (updating || (center && (path === '/api/center' || path.startsWith('/api/center/')))) {
        if (req.headers['x-questboard-control'] !== '1' ||
            (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
          fail(403, '仅允许本机控制中心操作');
        if (req.method === 'POST') {
          if (origin !== 'http://' + host) fail(403, '控制请求必须来自本机看板');
          if (profile?.demo && path.startsWith('/api/center/project-')) {
            fail(403, '离线演示仅可使用预设的临时工程');
          }
          const body = await readRequest();
          if (updating) {
            if (path !== '/api/update/install') return json(res, await update.command(path.slice('/api/update/'.length), body));
            const plan = await update.prepare(body.version);
            update.draining = true;
            center.pause('正在更新，请稍后再试');
            json(res, { id: plan.id });
            server.emit('update', plan);
            return;
          }
          if (path.startsWith('/api/center/chat/')) {
            if (!chat) fail(403, '离线演示不连接对话平台');
            const action = path.slice('/api/center/chat/'.length);
            if (action === 'stream') return chat.stream(body, res);
            return json(res, await chat.command(action, body));
          }
          if (path.startsWith('/api/center/jobs/') && !Number.isSafeInteger(body.controlRevision))
            fail(400, '请刷新控制中心后再操作');
          return json(res, await center.command(path, body));
        }
        if (req.method === 'GET') {
          if (updating && path === '/api/update') return json(res, update.status());
          if (path === '/api/center') return json(res, center.snapshot(searchParams.get('project')));
          const events = path.match(/^\/api\/center\/jobs\/([1-9]\d*)$/);
          if (events) return json(res, center.events(Number(events[1])));
        }
        fail(404, '找不到调度接口');
      }
      const ticket = path.match(/^\/api\/tickets\/(\d+)(?:\/([a-z]+))?$/);
      if (req.method === 'GET') {
        if (!path.startsWith('/api/')) return await staticFile(res, path, profile);
        if (path === '/api/health') return json(res, { app: 'QuestBoard' });
        if (path === '/api/projects') return json(res, store.projects());
        if (path === '/api/providers') return json(res, center?.platforms() ??
          { providers: [], external: [{ id: 'mcp', name: 'MCP' }] });
        if (path === '/api/tickets') {
          const query = Object.fromEntries(searchParams);
          if (searchParams.size === 1 && searchParams.has('project')) {
            const tag = `"${Number(query.project)}-${store.version(query.project)}"`;
            res.setHeader('ETag', tag);
            if (req.headers['if-none-match'] === tag) {
              res.statusCode = 304;
              return res.end();
            }
          }
          return json(res, store.list({ ...query, project: Number(query.project) }));
        }
        if (ticket && !ticket[2]) return json(res, store.get(Number(ticket[1])));
        const match = path.match(/^\/api\/images\/(\d+)$/);
        if (match) return await image(res, Number(match[1]), searchParams.get('thumb') === '1');
      } else if (req.method === 'POST') {
        const body = await readRequest();
        if (path === '/api/projects') return json(res, store.createProject(body));
        if (body.provider !== undefined && (path === '/api/tickets' || ['edit', 'claim'].includes(ticket?.[2]))) {
          const id = body.provider;
          if (id !== '' && id !== 'mcp' && !center?.providers.has(id) && !center?.external.has(id)) {
            fail(400, '执行平台无效');
          }
        }
        if (path === '/api/tickets') return json(res, store.create(body));
        if (path === '/api/claim-next') return json(res, store.claimNext(body));
        if (['accept', 'reopen'].includes(ticket?.[2]) && !Number.isSafeInteger(body.revision))
          fail(400, '验收或退回需要需求版本号');
        if (ticket?.[2]) return json(res, store.action(Number(ticket[1]), ticket[2], body));
      } else {
        fail(405, '不支持的请求方法');
      }
      fail(404, '找不到接口');
    } catch (error) {
      req.resume();
      res.statusCode = error.status ?? 500;
      if (!error.status) console.error(error);
      json(res, { error: error.status ? error.message : '服务异常，请查看本机服务日志' });
    }
  });
  server.chat = chat;
  return server;
}
