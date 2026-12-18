import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';

// A local marker keeps the preview separate even when the directory is renamed.
// Fail on unreadable markers instead of silently opening the regular instance.
export function runtime(root = resolve(import.meta.dirname, '..'), env = process.env) {
  const preview = !!statSync(join(root, '.questboard-preview'), { throwIfNoEntry: false });
  const port = Number(preview ? env.QUESTBOARD_NEXT_PORT || 4327 : env.QUESTBOARD_PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (preview && port === 4317)) {
    throw new Error(preview ? '开发预览端口无效或与正式版冲突' : '无效的 QUESTBOARD_PORT');
  }
  const dir = preview ? join(root, 'data-preview') : resolve(env.QUESTBOARD_DATA || join(root, 'data'));
  const url = 'http://127.0.0.1:' + port;
  return { preview, port, dir, url, guide: join(root, 'QuestBoardForAgent.md'),
    endpoint: preview ? url : env.QUESTBOARD_URL || url };
}
