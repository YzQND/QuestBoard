#!/usr/bin/env node
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { runtime } from './src/runtime.mjs';
const { preview, endpoint } = runtime();

const help = `QuestBoard · Agent CLI
node agent.mjs <命令> [ID] [选项]

  projects
  providers
  create-project --name 名称
  list --project ID [--status open|active|review|done] [--category 分类] [--priority P0..P3] [--agent 执行者] [--q 关键词]
  get ID
  image 图片ID --out 新文件路径
  create --project ID --title 标题 --description 描述 [--acceptance 验收标准] [--category 分类] [--priority P0..P3] [--provider 平台ID] [--actor 作者] [--image 文件]

以下操作均需 --actor 名称，或设置 QUESTBOARD_ACTOR。
  edit ID --revision 版本号 [--title 标题] [--description 原需求描述] [--reopen-reason 本轮问题描述] [--acceptance 验收标准] [--category 分类] [--priority P0..P3] [--provider 平台ID] [--image 追加图片]
  delete ID --revision 版本号  删除未派发的待接单需求
  claim-next --project ID [--category 分类] [--priority P0..P3]
  claim ID [--revision 版本号]
  heartbeat ID --token 令牌
  progress ID --token 令牌 --text 进度 [--image 文件]
  release ID --token 令牌 [--text 原因]
  submit ID --token 令牌 --text 结果 [--verification 验证记录] [--image 文件]
  comment ID [--text 说明] [--image 文件]
  accept ID --revision 版本号
  reopen ID --text 返工原因 --revision 版本号 [--image 本轮参考图]

领取成功后请保密保存返回的 token，后续可通过 QUESTBOARD_TOKEN 传入。
claim-next 仅自动领取未指定平台的需求，返回 null 表示暂无匹配需求。长任务请在 leaseUntil（毫秒时间戳）前续期。
--revision 取自 get 返回的 revision，若需求已变更则拒绝此次操作。
--image 可重复，最多 6 张 PNG、JPEG 或 WebP，每张不超过 8 MiB。
${preview ? '开发预览仅访问 ' + endpoint + '。' : '服务地址默认跟随 QUESTBOARD_PORT（默认 4317），可通过 QUESTBOARD_URL 指定。'}
成功输出 JSON，失败向 stderr 输出 JSON 并以非零状态退出。`;

// Keep each command's accepted fields explicit, especially for credentials.
const commands = {
  projects: [],
  providers: [],
  'create-project': ['name'],
  list: ['project', 'status', 'category', 'priority', 'agent', 'q'],
  get: [],
  image: ['out'],
  create: ['project', 'title', 'description', 'acceptance', 'category', 'priority', 'provider', 'actor', 'image'],
  edit: ['revision', 'title', 'description', 'reopen-reason', 'acceptance', 'category', 'priority', 'provider', 'actor', 'image'],
  delete: ['revision', 'actor'],
  'claim-next': ['project', 'actor', 'category', 'priority'],
  claim: ['actor', 'revision'],
  heartbeat: ['actor', 'token'],
  progress: ['actor', 'token', 'text', 'image'],
  release: ['actor', 'token', 'text'],
  submit: ['actor', 'token', 'text', 'verification', 'image'],
  comment: ['actor', 'text', 'image'],
  accept: ['actor', 'revision'],
  reopen: ['actor', 'text', 'revision', 'image'],
};

function positiveId(value, label = 'ID') {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`请为 ${label} 指定有效的正整数`);
  }
  return Number(value);
}

async function attachment(file) {
  const info = await stat(file);
  if (!info.isFile() || !info.size || info.size > 8 * 1024 * 1024) {
    throw new Error(`请选择非空且不超过 8 MiB 的图片文件 ${file}`);
  }
  return { name: basename(file), data: await readFile(file, 'base64') };
}

async function request(path, body, out) {
  const base = endpoint.replace(/\/+$/, '');
  const res = await fetch(`${base}/api/${path}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw Object.assign(new Error(detail?.error || `HTTP ${res.status}`), { status: res.status });
  }
  if (!out) return res.json();
  if (!res.headers.get('content-type')?.startsWith('image/')) throw new Error('服务未返回图片');
  const data = Buffer.from(await res.arrayBuffer());
  await writeFile(out, data, { flag: 'wx' });
  return { path: out, bytes: data.length };
}

async function run(command, args) {
  if (!Object.hasOwn(commands, command)) throw new Error('未知命令，请使用 --help 查看用法');
  const fields = commands[command];
  const options = Object.fromEntries(
    fields.map((key) => [key, { type: 'string', multiple: key === 'image' }]),
  );
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const needsId = !['projects', 'providers', 'create-project', 'list', 'create', 'claim-next'].includes(command);
  if (positionals.length !== Number(needsId)) throw new Error('命令参数数量有误，请使用 --help 查看用法');
  const id = needsId ? positiveId(positionals[0]) : null;
  if (fields.includes('project')) values.project = positiveId(values.project, '--project');
  if (['edit', 'delete', 'accept', 'reopen'].includes(command) || values.revision !== undefined)
    values.revision = positiveId(values.revision, '--revision');
  if (values['reopen-reason'] !== undefined) {
    values.reopenReason = values['reopen-reason'];
    delete values['reopen-reason'];
  }
  if (fields.includes('actor')) {
    values.actor ??= process.env.QUESTBOARD_ACTOR;
    if (command !== 'create' && !values.actor?.trim()) throw new Error('需要 --actor 或 QUESTBOARD_ACTOR');
  }
  if (fields.includes('token')) {
    values.token ??= process.env.QUESTBOARD_TOKEN;
    if (!values.token) throw new Error('需要 --token 或 QUESTBOARD_TOKEN');
  }
  if (values.image) {
    if (values.image.length > 6) throw new Error('单次最多上传 6 张图片');
    values.images = await Promise.all(values.image.map(attachment));
    delete values.image;
  }

  switch (command) {
    case 'providers':
      return request('providers');
    case 'projects':
      return request('projects');
    case 'create-project':
      return request('projects', values);
    case 'list':
      return request(`tickets?${new URLSearchParams(values)}`);
    case 'get':
      return request(`tickets/${id}`);
    case 'image':
      if (!values.out) throw new Error('请通过 --out 指定新文件路径');
      return request(`images/${id}`, undefined, values.out);
    case 'create':
      values.creator = values.actor;
      delete values.actor;
      return request('tickets', values);
    case 'claim-next':
      return request('claim-next', values);
    default:
      return request(`tickets/${id}/${command}`, values);
  }
}

const [command, ...args] = process.argv.slice(2);
if (!command || ['help', '--help', '-h'].includes(command)) {
  console.log(help);
} else {
  try {
    console.log(JSON.stringify(await run(command, args)));
  } catch (error) {
    const message =
      error.message === 'fetch failed'
        ? '无法连接 QuestBoard，请检查服务是否启动及 QUESTBOARD_URL'
        : error.message;
    console.error(JSON.stringify({ error: message, status: error.status }));
    process.exitCode = 1;
  }
}
