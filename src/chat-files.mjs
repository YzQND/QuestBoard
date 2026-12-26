import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { maxText, readText, safePath, saveText } from '../dispatch/files.mjs';
import { ensure } from '../dispatch/queue.mjs';
import { scopes, workspace } from '../dispatch/resources.mjs';
import { work } from '../dispatch/worker.mjs';
import { entries, reference } from './chat-context.mjs';

const string = { type: 'string' };
const offset = { type: 'integer', minimum: 0 };

function readProject(cwd, { path, offset = 0 }) {
  [path] = scopes(cwd, [path]);
  const file = reference(cwd, safePath(cwd, path));
  const stat = statSync(file);
  ensure(stat.isFile() && Number.isSafeInteger(offset) && offset >= 0 && offset <= stat.size, '请选择文件和有效的读取位置');
  if (stat.size <= maxText) {
    const { bytes, version } = readText(cwd, path);
    return { version, text: bytes.toString('utf8', offset).replace(/^\uFEFF/, '') };
  }
  // Large references remain readable in chunks without loading the entire
  // file or offering a partial document as the basis for a replacement.
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, offset);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(buf.subarray(0, n), { stream: offset + n < stat.size });
    ensure(!text.includes('\0'), '请读取 UTF-8 文本文件');
    const next = offset + Buffer.byteLength(text);
    return { text, nextOffset: next < stat.size ? next : undefined, editable: false };
  } finally { closeSync(fd); }
}

// The driver has no native write grant to the project. A turn may outlive
// a checkout, merge or another producer's edit, so authorize each save.
export function projectTools(store, { project, cwd }, task) {
  function check(q, path) {
    ensure(!task.stopped, '对话已停止');
    const settings = q.settings(project);
    ensure(settings?.cwd === cwd && workspace(cwd) === cwd, '工程目录已变化，请重新发送');
    if (path) {
      safePath(cwd, path);
      ensure(q.canWriteChat(project, cwd, path, task.write), '文件正在被占用或超出写入范围。其他对话正在直接编辑时请稍后再试，有在办分支时仅可写 docs/');
    }
    return settings;
  }

  function tool(name, description, properties, required, run) {
    return {
      name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
      async call(args) {
        try {
          const settings = store.control(q => check(q));
          task.emit('tool', name + (args.path ? ' · ' + args.path : ''));
          return { text: JSON.stringify(await run(args, settings)) };
        } catch (e) {
          return { text: JSON.stringify({ error: e.status ? e.message : '无法访问工程文件，请检查路径和内容后重试' }) };
        }
      },
    };
  }

  return [
    tool('list_project_files', 'List the main project directory at a relative path. Omit path for the root.',
      { path: string, offset }, [], ({ path, offset = 0 }) => {
        const files = entries(cwd, path);
        return { total: files.length, files: files.slice(offset, offset + 250) };
      }),
    tool('read_project_file', 'Read a UTF-8 main project file by relative path. Use the returned version for edits. ' +
      'For large references, pass nextOffset as offset to continue reading.',
      { path: string, offset }, ['path'], args => readProject(cwd, args)),
    tool('write_project_file', 'Save UTF-8 text up to 512 KiB to the main project. Use this tool when native project edits are unavailable. ' +
      'Pass the version from read_project_file for edits, omit it for new files. Use relative paths. ' +
      'While a task branch is active only docs/ is writable. The producer reviews and commits changes manually.',
      { path: string, text: string, version: string }, ['path', 'text'], async ({ path, text, version = null }, settings) => {
        [path] = scopes(cwd, [path]);
        store.control(q => check(q, path));
        const git = settings.isolated || (settings.gitCommit && existsSync(join(cwd, '.git', 'index')));
        if (git) await work('checkChatFile', { cwd, path, create: version === null });
        return store.control(q => {
          const current = check(q, path);
          ensure(current.isolated === settings.isolated && current.gitCommit === settings.gitCommit, '工程设置已变化，请重试');
          if (version === null) mkdirSync(dirname(join(cwd, path)), { recursive: true });
          return saveText({ cwd, path, text, version, gitDir: git && join(cwd, '.git') });
        });
      }),
  ];
}
