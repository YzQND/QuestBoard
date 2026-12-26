import { watch } from 'node:fs';
import { work } from './worker.mjs';

// Watch events only invalidate a short cache. Git remains authoritative,
// including on a missed event, and every write still rechecks on disk.
// No timers scan idle projects. A watch expires with its last visible tab.
export class LocalChanges {
  constructor() { this.entries = new Map(); }

  create(cwd) {
    const entry = {};
    this.entries.set(cwd, entry);
    if (process.platform === 'win32') {
      try {
        entry.watcher = watch(cwd, { recursive: true, persistent: false }, () => { entry.invalid = true; });
        entry.watcher.on('error', () => {
          entry.watcher?.close();
          entry.watcher = null;
          entry.invalid = true;
        });
      } catch { /* fall back to visible-tab polling */ }
    }
    return entry;
  }

  scan(cwd, force) {
    const e = this.entries.get(cwd) || this.create(cwd);
    clearTimeout(e.expiry);
    e.expiry = setTimeout(() => this.forget(cwd), 20000);
    e.expiry.unref();
    if (e.pending) {
      // A forced refresh can arrive after Git has already read the old index.
      // Waiters share the next scan instead of starting competing Git processes.
      if (!force && !e.invalid) return e.pending;
      e.invalid = true;
      return e.pending.then(() => this.scan(cwd, false));
    }
    if (!force && e.value && !e.invalid && Date.now() - e.time < (e.watcher ? 30000 : 3500)) return e.value;
    e.invalid = false;
    e.value = null;
    e.pending = work('scanFiles', { cwd }).then(value => {
      e.time = Date.now();
      e.value = value;
      return value;
    }).finally(() => { e.pending = null; });
    return e.pending;
  }

  invalidate(cwd) {
    const entry = this.entries.get(cwd);
    if (entry) entry.invalid = true;
  }

  forget(cwd) {
    const entry = this.entries.get(cwd);
    if (!entry) return;
    clearTimeout(entry.expiry);
    entry.watcher?.close();
    this.entries.delete(cwd);
  }

  close() {
    for (const cwd of this.entries.keys()) this.forget(cwd);
  }
}
