import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acpAdapter } from './acp.mjs';
import { claude } from './claude.mjs';
import { codex, codexCatalog, sessionLink } from './codex.mjs';

// Trusted local code only. No identifier received over HTTP selects a file,
// command, credentials or executable. External MCP queues have no driver.
const slug = /^[a-z][a-z0-9_-]{0,31}$/;
const label = name => typeof name === 'string' && name.trim() && name.length <= 64 &&
  !/[\p{Cc}\p{Bidi_Control}]/u.test(name);

export function register(registry, id, adapter) {
  if (typeof id !== 'string' || !slug.test(id) || id === 'mcp' || registry.has(id) ||
      !label(adapter?.name) || typeof adapter.create !== 'function') throw new Error('Invalid agent adapter');
  for (const key of ['catalog', 'link']) {
    if (adapter[key] !== undefined && typeof adapter[key] !== 'function') throw new Error('Invalid adapter method ' + key);
  }
  // Native tools run with the provider's own permission model. A provider
  // must explicitly opt in without claiming to supply an OS sandbox.
  if (adapter.tools !== true || (adapter.sandbox !== true && adapter.nativeTools !== true))
    throw new Error('Managed adapters require ticket tools and a declared execution policy');
  for (const key of ['resume', 'phases', 'steer', 'interrupt', 'images', 'extraRoots', 'nativeTools', 'sandbox', 'chatReadOnly', 'chatNativeWrite']) {
    if (adapter[key] !== undefined && typeof adapter[key] !== 'boolean') throw new Error('Invalid capability ' + key);
  }
  if (adapter.phases && !adapter.resume) throw new Error('Phased work requires resume');
  if (adapter.limit !== undefined && (!Number.isSafeInteger(adapter.limit) || adapter.limit < 1))
    throw new Error('Invalid adapter concurrency');
  registry.set(id, Object.freeze({ resume: false, phases: false, steer: false, interrupt: false,
    images: false, extraRoots: false, ...adapter }));
}

// Publish only public capabilities, never raw adapter options or sessions.
export function capabilities(id, p) {
  return {
    id, name: p.name || id, catalog: !!p.catalog, resume: !!p.resume, phases: !!(p.phases && p.resume),
    steer: !!p.steer, interrupt: !!p.interrupt, images: !!p.images, extraRoots: !!p.extraRoots,
    tools: !!p.tools, sandbox: !!p.sandbox, nativeTools: !!p.nativeTools, link: !!p.link, limit: p.limit,
  };
}

export const providers = new Map();
register(providers, 'codex', {
  name: 'Codex', chat: true, chatReadOnly: true, chatNativeWrite: true, create: codex, catalog: codexCatalog, link: sessionLink,
  tools: true, sandbox: true, resume: true, phases: true, steer: true, interrupt: true,
  images: true, extraRoots: true,
});

register(providers, 'claude', claude);

// Read only at startup. The operator owns these files, never the selected game.
// Build a new map so an invalid configuration cannot partially alter defaults.
export async function loadProviders(file, modulePath = process.env.QUESTBOARD_ADAPTERS) {
  const registry = new Map(providers);
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (text !== undefined) {
    const invalid = () => { throw new Error('Invalid runners.json. Expected a map of ACP agents under "acp".'); };
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { invalid(); }
    if (!data?.acp || typeof data.acp !== 'object' || Array.isArray(data.acp) ||
        Object.keys(data).length !== 1 || Object.keys(data.acp).length > 64) invalid();
    for (const [id, config] of Object.entries(data.acp)) {
      if (!config || Object.keys(config).some(k => !['name', 'command', 'args', 'mcpOnly', 'resume', 'limit'].includes(k)))
        invalid();
      register(registry, id, acpAdapter(config));
    }
  }
  if (modulePath) {
    if (!isAbsolute(modulePath) || !modulePath.endsWith('.mjs')) throw new Error('Expected an absolute .mjs path');
    const { default: adapters } = await import(pathToFileURL(modulePath).href);
    if (!Array.isArray(adapters) || !adapters.length) throw new Error('Expected a nonempty adapter array');
    for (const { id, ...adapter } of adapters) register(registry, id, adapter);
  }
  return registry;
}

// Explicit ACP entries and extension modules always win.
export function autoRegister(registry, agy) {
  if (!agy || registry.has('antigravity')) return false;
  register(registry, 'antigravity', acpAdapter({
    name: 'Google Antigravity', command: agy, args: ['acp', '--disable-telemetry'], resume: true,
  }));
  return true;
}

// An optional, data-only list of separately addressable external clients.
// Names describe routing, not proof of a local process's identity.
export function loadExternal(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  const invalid = () => { throw new Error('Invalid agents.json. Expected {"mcp":{"client-id":"Display name"}}'); };
  if (!data?.mcp || typeof data.mcp !== 'object' || Array.isArray(data.mcp) ||
      Object.keys(data).length !== 1 || Object.keys(data.mcp).length > 64) invalid();
  const queues = new Map();
  for (const [id, name] of Object.entries(data.mcp)) {
    if (!slug.test(id) || !label(name)) invalid();
    queues.set('mcp.' + id, name.trim());
  }
  return queues;
}
