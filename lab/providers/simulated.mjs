import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Deterministic echo fixture, shared only across connections of one experiment.
export function simulation() {
  const saved = new Map();
  function open({ id = randomUUID(), save = false }) {
    let next, stopped;
    return {
      id,
      async run(text, emit) {
        next = text.match(/QB-\w+/)?.[0] ?? saved.get(id);
        if (save) saved.set(id, next);
        stopped = false;
        emit('start', '模拟执行开始');
        await delay(25);
        if (stopped) return { status: 'interrupted', answer: '' };
        emit('message', next);
        return { status: 'completed', answer: next };
      },
      async interrupt() { stopped = true; },
      async steer(text) { next = text.match(/QB-\w+/)?.[0]; },
    };
  }
  return async () => ({
    name: '本地模拟 · 未调用模型', info: '模拟适配器，仅检查调度逻辑和事件流',
    open, resume: open, close() {},
  });
}
