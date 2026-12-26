import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensure } from '../dispatch/queue.mjs';
import { scopes, workspace } from '../dispatch/resources.mjs';

const handbook = 'QuestBoardForProducer.md';
const guide = fileURLToPath(new URL('../' + handbook, import.meta.url));
const ignored = /^(?:\.|node_modules$|Binaries$|DerivedDataCache$|Intermediate$|Saved$|Library$|Temp$|obj$|dist$)|\.(?:pem|pfx|key|sqlite|db)$/i;
const limit = 64000;

export function reference(cwd, path) {
  ensure(cwd, '请先在执行设置中绑定工程目录', 400);
  const [name] = scopes(cwd, [path]);
  ensure(!name.split('/').some(part => ignored.test(part)), '该文件不用于对话', 400);
  const file = join(cwd, name);
  ensure(statSync(file, { throwIfNoEntry: false }), '找不到工程文件 ' + path, 404);
  return file;
}

export function entries(cwd, path = '') {
  const dir = path ? reference(cwd, path) : cwd;
  ensure(dir && statSync(dir, { throwIfNoEntry: false })?.isDirectory(), '找不到该工程目录', 404);
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => !ignored.test(entry.name) && (entry.isFile() || entry.isDirectory()))
    .map(entry => ({ path: path ? path + '/' + entry.name : entry.name, dir: entry.isDirectory() }))
    .sort((a, b) => b.dir - a.dir || a.path.localeCompare(b.path));
}

export function readRef(cwd, path) {
  const file = reference(cwd, path);
  const info = statSync(file);
  if (info.isDirectory()) return entries(cwd, path).slice(0, 150).map(f => f.path + (f.dir ? '/' : '')).join('\n');
  ensure(info.size <= 2 * 1024 * 1024, '请选择 2 MiB 以内的文本文件', 400);
  const text = readFileSync(file, 'utf8');
  ensure(!text.includes('\0'), '请引用文本文件，图片请通过附件上传', 400);
  return text.slice(0, limit) + (text.length > limit ? '\n[…]' : '');
}

export function projectFolder(store, project) {
  const settings = store.control(q => q.settings(project));
  const cwd = settings?.cwd || '';
  const name = store.projects().find(p => p.id === project)?.name;
  ensure(name, '找不到项目', 404);
  if (cwd) ensure(workspace(cwd) === cwd, '工程目录已变化，请检查执行设置');
  return { project, name, cwd, isolated: !!settings?.isolated };
}

export function agentFile(cwd) {
  if (!cwd) return;
  const names = readdirSync(cwd);
  return ['agents.md', 'agent.md'].map(file => names.find(n => n.toLowerCase() === file)).find(Boolean);
}

export function context(store, project) {
  const folder = projectFolder(store, project);
  const access = !folder.cwd ? 'local' : store.control(q => q.versions.hasBranch(project)) ? 'docs' : 'project';
  return { ...folder, access, auto: [handbook, agentFile(folder.cwd)].filter(Boolean), paths: store.chats.paths(project) };
}

export function documents(ctx) {
  return [...new Set([...ctx.auto, ...ctx.paths])].map((path, i) => ({
    path, text: i ? readRef(ctx.cwd, path) : readFileSync(guide, 'utf8'),
  }));
}

export function instructions(ctx, protectedMain) {
  return [
    'Help the producer discuss designs for ' + ctx.name + '. Leave Git commits and dispatch to the producer.',
    !ctx.cwd ? 'Read and write requested documents in the chat folder.' :
      'Use native tools to explore the main project at ' + ctx.cwd + '. ' +
      (protectedMain ? 'For project edits use read_project_file and write_project_file with project-relative paths. ' +
        'While branches are active only docs/ is writable. Never edit the checkout from shell commands or save project files in scratch.' :
        'Native project edits are available this turn. Leave changes uncommitted for producer review.'),
    'Keep any subagents within this turn’s permissions and finish their work before replying.',
    'Use the board tools for tickets. Check for overlap, use draft_ticket to preview or revise, and call create_ticket only on an explicit request to publish. Omit tickets to publish the latest draft unchanged. Report only returned IDs.',
    'Optional publishing guide: ' + guide,
  ].join('\n');
}

export function compose({ prompt, inputs, tickets, batch, history, paths }) {
  return [
    history && 'Prior discussion:\n' + history,
    batch && 'Latest batch: ' + JSON.stringify(batch),
    tickets.length && 'Referenced tickets: ' + JSON.stringify(tickets),
    inputs.images.length && 'Attached images in order (imageIds for tickets): ' + JSON.stringify(inputs.images),
    paths.length && 'Files:\n' + paths.join('\n'),
    prompt,
  ].filter(Boolean).join('\n\n');
}
