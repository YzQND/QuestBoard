// Both external clients and single-turn adapters use the same MCP framing.
// Each supplies its own tool list, instructions and authorization checks.
export class ToolError extends Error {}
export function check(ok, message) {
  if (!ok) throw new ToolError(message);
}

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const modern = '2026-07-28';
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const serverInfo = { name: 'questboard', version: '1.0.0' };
const capabilities = { tools: {} };
const cache = { cacheScope: 'private', ttlMs: 0 };
const meta = 'io.modelcontextprotocol/';

export function serveMcp({ tools, instructions, invoke, input = process.stdin, output = process.stdout, maxLine = 262144 }) {
  let handshake = 'new', windowStart = 0, count = 0;
  const pending = new Map();
  let paused = false;
  function send(message) {
    if (output.destroyed || output.writableEnded) return;
    // Pause incoming requests while large attachment replies are being drained.
    if (!output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') && !paused) {
      paused = true;
      input.pause();
      output.once('drain', () => { paused = false; input.resume(); });
    }
  }

  async function receive(line) {
    let msg;
    try { msg = JSON.parse(line); }
    catch { return send({ error: { code: -32700, message: 'Parse error' } }); }
    const { id, method, params = {} } = msg ?? {};
    const validId = Number.isSafeInteger(id) || typeof id === 'string';
    const error = (code, message, data) => send({ id: validId ? id : undefined, error: { code, message, data } });
    if (!object(msg) || msg.jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !validId)) {
      return error(-32600, 'Invalid request');
    }
    if (id === undefined) {
      if (method === 'notifications/initialized' && handshake === 'opening') handshake = 'ready';
      if (method === 'notifications/cancelled') pending.get(params?.requestId)?.abort();
      return;
    }
    if (!object(params) || pending.has(id)) return error(-32602, 'Invalid params or duplicate ID');
    if (method === 'initialize') {
      if (handshake !== 'new' || typeof params.protocolVersion !== 'string') return error(-32602, 'Invalid initialize');
      handshake = 'opening';
      const protocolVersion = legacy.includes(params.protocolVersion) ? params.protocolVersion : legacy[0];
      return send({ id, result: { protocolVersion, serverInfo, capabilities, instructions } });
    }
    const requested = params._meta?.[meta + 'protocolVersion'];
    const current = requested !== undefined || handshake === 'new' || method === 'server/discover';
    if (current) {
      if (typeof requested !== 'string' || !object(params._meta?.[meta + 'clientCapabilities'])) {
        return error(-32602, 'Provide MCP request metadata or initialize first.');
      }
      if (requested !== modern) return error(-32022, 'Unsupported protocol version', { requested, supported: [modern] });
    } else if (handshake !== 'ready' && method !== 'ping') return error(-32602, 'Initialization incomplete');
    const reply = result => send({ id, result: current ?
      { resultType: 'complete', _meta: { [meta + 'serverInfo']: serverInfo }, ...result } : result });
    if (method === 'server/discover') return reply({ ...cache, supportedVersions: [modern], capabilities, instructions });
    if (method === 'ping' && !current) return reply({});
    if (method === 'tools/list') return reply(current ? { tools, ...cache } : { tools });
    if (method !== 'tools/call') return error(-32601, 'Method not found');
    const tool = tools.find(t => t.name === params.name);
    const { arguments: args = {} } = params;
    if (!tool || !object(args)) return error(-32602, 'Unknown tool or malformed arguments');
    if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); count = 0; }
    const controller = new AbortController();
    try {
      check(++count <= 40 && pending.size < 4, 'Too many requests. Retry shortly.');
      pending.set(id, controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const result = await invoke(tool, args, signal);
      if (!controller.signal.aborted) reply(result);
    } catch (e) {
      const text = e instanceof ToolError ? e.message : 'Cannot confirm the request. Check the local QuestBoard instance.';
      if (!controller.signal.aborted) reply({ isError: true, content: [{ type: 'text', text }] });
    } finally { pending.delete(id); }
  }

  // Bound even unterminated input. A malformed line cannot spill into a later request.
  let line = '';
  input.setEncoding('utf8').on('data', chunk => {
    const pieces = chunk.split('\n');
    for (const [i, part] of pieces.entries()) {
      if (i) { void receive(line ?? ''); line = ''; }
      if (line !== null) line = line.length + part.length <= maxLine ? line + part : null;
    }
  });
  input.once('close', () => {
    for (const controller of pending.values()) controller.abort();
  });
}
