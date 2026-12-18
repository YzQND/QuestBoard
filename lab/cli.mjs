import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { probe } from './probe.mjs';
import { codex } from './providers/codex.mjs';
import { simulation } from './providers/simulated.mjs';
import { render } from './view.mjs';

const providers = new Map([
  ['simulated', { create: simulation(), waitMs: 1 }],
  ['codex', { create: codex, live: true }],
]);

async function main() {
  const { values } = parseArgs({ options: {
    provider: { type: 'string', default: 'simulated' },
    live: { type: 'boolean', default: false },
    model: { type: 'string' },
  } });
  const driver = providers.get(values.provider);
  if (!driver || Boolean(driver.live) !== values.live) {
    throw new Error('请指定已注册的适配器。真实调用须同时指定 --provider 名称和 --live');
  }
  const report = await probe(options => driver.create({ ...options, model: values.model }), {
    waitMs: driver.waitMs,
    onEvent(id, { kind, text }) { console.log(`#${id}  ${kind}  ${text}`); },
  });
  const dir = new URL('../test-results/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  const output = new URL(`agent-lab-${values.provider}.html`, dir);
  writeFileSync(output, render(report));
  console.log(fileURLToPath(output));
  if (report.checks.some(check => check.status === 'fail')) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
