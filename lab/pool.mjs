// In-process limits for the isolated scheduling experiment.
class Lane {
  active = 0;
  peak = 0;
  waiting = [];

  constructor(limit) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Expected a positive capacity');
    this.limit = limit;
  }

  async run(work) {
    if (this.active < this.limit) {
      this.active++;
      this.peak = Math.max(this.peak, this.active);
    } else {
      await new Promise((resolve) => this.waiting.push(resolve));
    }
    try {
      return await work();
    } finally {
      // Hand the occupied slot directly to the oldest waiter, preventing queue jumps.
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

export class Pool {
  #tasks;
  #resources;

  constructor({ limit, capacity = {} }) {
    this.#tasks = new Lane(limit);
    this.#resources = new Map(Object.entries(capacity).map(([name, n]) => [name, new Lane(n)]));
  }

  #resource(name) {
    const lane = this.#resources.get(name);
    if (!lane) throw new Error(`Unknown resource: ${name}`);
    return lane;
  }

  get peak() {
    return this.#tasks.peak;
  }

  peakFor(name) {
    return this.#resource(name).peak;
  }

  run(work) {
    return this.#tasks.run(() => work({
      withResource: (name, use) => this.#resource(name).run(use),
    }));
  }
}
