import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { ensure } from './queue.mjs';

// Keep the regular and preview instances in separate ranges, even while
// their agents have not yet started UE. Port 3000 belongs to the producer.
const first = existsSync(new URL('../.questboard-preview', import.meta.url)) ? 3101 : 3001;
export function portFree(port) {
  return new Promise(resolve => {
    const server = createServer(socket => socket.destroy());
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

export async function leasePort(store, job) {
  if (job.mcpPort) {
    ensure(await portFree(job.mcpPort), 'UE MCP 端口仍在使用，请先关闭对应编辑器');
    return job.mcpPort;
  }
  const used = new Set(store.control(q => q.current().map(j => j.mcpPort)));
  for (let port = first; port < first + 99; port++) {
    if (used.has(port) || !await portFree(port)) continue;
    // Recheck the grant under the queue transaction after asynchronous I/O.
    if (store.control(q => q.reservePort(job, port))) return port;
  }
  ensure(false, '未能分配空闲的 UE MCP 端口');
}
