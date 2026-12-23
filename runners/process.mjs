import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

export function mcpEnvironment(port) {
  if (port == null) return {};
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('任务 MCP 端口无效'), { safe: true, pause: true });
  }
  return { MCP_NATIVE_PORT: String(port), QB_MCP_PORT: String(port) };
}

// Never let a board launched from an editor shell donate that editor's port,
// even to a resumed phase without an editor grant. Windows folds key casing.
export function agentEnvironment(port) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:MCP_NATIVE_PORT|QB_MCP_PORT)$/i.test(name)) delete env[name];
  }
  return Object.assign(env, mcpEnvironment(port));
}

// One trusted executable, never a shell or a command from the ticket. Do not
// pass board credentials, another provider's login or nested-session markers.
export function spawnLines({ command, args, cwd, onLine, onExit, onDiagnostic, env = {}, claude = false, mcpPort }) {
  if (!isAbsolute(command) || /\.(cmd|bat|ps1)$/i.test(command)) throw new Error('Invalid agent executable');
  const base = Object.fromEntries(Object.entries(agentEnvironment(mcpPort)).filter(([name]) =>
    !/^(?:QUESTBOARD_|CODEX_|OPENAI_|CLAUDECODE$|CLAUDE_CODE_(?:SESSION|ENTRYPOINT)|NODE_OPTIONS$|GIT_)/i.test(name)
    && (claude || !/^(?:ANTHROPIC_|CLAUDE_)/i.test(name))));
  const child = spawn(command, args, { cwd, env: { ...base, ...env }, windowsHide: true,
    shell: false, stdio: ['pipe', 'pipe', onDiagnostic ? 'pipe' : 'ignore'] });
  if (onDiagnostic) {
    child.stderr.setEncoding('utf8');
    let tail = '';
    child.stderr.on('data', chunk => {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop().slice(-2048);
      for (const line of lines) onDiagnostic(line.slice(-2048));
    });
    child.stderr.on('end', () => onDiagnostic(tail));
    child.stderr.on('error', () => {});
  }
  let partial = '', invalid = false, closing, exited = false;
  const done = Promise.withResolvers();
  function abort() {
    invalid = true;
    if (!exited) child.kill();
  }
  function line(value) {
    if (value.length > 16 * 1024 * 1024) return abort();
    if (value.trim()) onLine(JSON.parse(value));
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    if (invalid || closing) return;
    try {
      const lines = (partial + data).split('\n');
      partial = lines.pop();
      if (partial.length > 16 * 1024 * 1024) return abort();
      for (const value of lines) line(value);
    } catch { abort(); }
  });
  child.on('error', () => { invalid = true; });
  child.stdin.on('error', abort);
  child.stdout.on('error', abort);
  child.once('exit', () => { exited = true; });
  child.once('close', (code, signal) => {
    exited = true;
    if (!invalid && !closing) {
      try { line(partial); } catch { invalid = true; }
    }
    done.resolve();
    onExit(invalid ? null : code, signal);
  });
  function writable() {
    if (invalid || closing || exited || !child.stdin.writable || child.stdin.writableLength > 16 * 1024 * 1024)
      throw new Error('Agent transport closed');
  }
  async function shutdown() {
    child.stdin.end();
    if (!exited) child.kill();
    const force = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 1500);
    let timer;
    try {
      await Promise.race([done.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Agent shutdown timed out')), 10000);
      })]);
    } finally { clearTimeout(force); clearTimeout(timer); }
  }
  return {
    pid: child.pid,
    send(message) { writable(); child.stdin.write(JSON.stringify(message) + '\n'); },
    end(prompt) { writable(); child.stdin.end(prompt); },
    close() { return closing ??= shutdown(); },
  };
}
