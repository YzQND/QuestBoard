import { isAbsolute, join, relative, resolve } from 'node:path';

// A board and its sibling projects move together. Never anchor stored
// paths to the caller's working directory or relocate an external tool.
const board = resolve(import.meta.dirname, '..');
const sibling = value => typeof value === 'string' && /^\.\.[\\/][^\\/]/.test(value) &&
  value.split(/[\\/]/).slice(1).every(part => part && part !== '.' && part !== '..' && !part.includes(':'));

export function storedPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) return value;
  const path = relative(board, value);
  return sibling(path) ? path.replaceAll('\\', '/') : value;
}

export function runtimePath(value) {
  return sibling(value) ? resolve(board, value) : value;
}

// Translate only fields owned by the host. File manifests, prompts, events
// and verification evidence are historical content, not location settings.
export function versionPaths(data, map) {
  const result = { ...data };
  if (data.cwd) result.cwd = map(data.cwd);
  if (data.verifyPath) result.verifyPath = map(data.verifyPath);
  for (const field of ['task', 'previous']) {
    const task = data[field];
    if (task?.path) result[field] = { ...task, path: map(task.path) };
  }
  if (data.recycle) {
    const archived = item => item.archive ? { ...item, archive: map(item.archive) } : { ...item };
    result.recycle = archived(data.recycle);
    if (data.recycle.copies) result.recycle.copies = data.recycle.copies.map(archived);
  }
  return result;
}

// UBT can change its working directory. Resolve project arguments before launch.
export function projectArgs(project, args) {
  return args.map(arg => arg.replace(/(^|=)\$\{project\}(?:[\\/](.*))?$/, (_, prefix, path) =>
    prefix + (path ? join(project, path) : project)));
}

// Compare entire path components, including across projects pointing at nested folders.
export function key(path) {
  return path.replaceAll('\\', '/').replace(/\/+$/, '').toUpperCase();
}

export function overlap(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}
