import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

// Keep worktree creation, Git scans, and merging off the HTTP and lease thread.
// No user input is evaluated as a command or a module name.
if (!isMainThread && workerData?.questboard) {
  const { command, payload } = workerData;
  try {
    const ops = {
      ...(await import('./worktrees.mjs')),
      ...(await import('./isolated.mjs')),
      ...(await import('./files.mjs')),
    };
    // A cache scan can take several seconds. Ask the owner to recheck the
    // acceptance and active jobs before deleting the first file.
    const value = command === 'buildMain'
      ? (await import('./main-build.mjs')).buildMain(payload)
      : command === 'cleanTaskCache'
      ? await (await import('./cache.mjs')).cleanTaskCache(payload, () => new Promise(resolve => {
          parentPort.once('message', resolve);
          parentPort.postMessage({ confirm: true });
        }))
      : await ops[command](payload);
    parentPort.postMessage({ value });
  } catch (e) {
    parentPort.postMessage({ failed: true, recovery: e.recovery, status: e.status || 409,
      message: e.status || e.safe ? e.message : '工作区异常，请检查路径、权限和 Git 状态' });
  }
}

export function work(command, payload, confirm) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { questboard: true, command, payload } });
    worker.on('message', r => {
      if (r.confirm) {
        let approved = false;
        try { approved = confirm?.() === true; } catch { /* Leave the request pending. */ }
        worker.postMessage(approved);
        return;
      }
      if (r.failed) reject(Object.assign(new Error(r.message), { status: r.status, recovery: r.recovery, safe: true }));
      else resolve(r.value);
    });
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('工作进程未能返回结果')));
  });
}
