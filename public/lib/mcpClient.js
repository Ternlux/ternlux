/**
 * MCP client: lets Ternlux use the tools of an MCP server the user added as a
 * connection (the "MCP server" connector), the other way round from
 * public/mcp, which lets outside AI apps use Ternlux.
 *
 * Two transports, as the connection form offers them:
 *
 *   http   Streamable HTTP. Each JSON-RPC request is a POST; the reply comes
 *          back as JSON or as a short event stream. The session id the server
 *          hands out on initialize is sent on every later request.
 *   stdio  A local command (`npx some-server`, `uvx …`, a binary). Ternlux
 *          starts it and talks newline-delimited JSON-RPC over stdin/stdout.
 *
 * Only what tools need is implemented: initialize, tools/list, tools/call and
 * ping. Server-to-client requests other than ping (sampling, roots,
 * elicitation) are answered "method not found", so a server that depends on
 * them fails loudly instead of hanging. Written directly, like the server side,
 * rather than pulling in an SDK.
 *
 * Sessions are pooled per connection and closed after a few idle minutes, so a
 * workflow that calls a stdio server many times starts it once.
 *
 * Config (the connection's decrypted config):
 *   mcpTransport  'http' | 'stdio'
 *   mcpUrl        http: the server's MCP endpoint
 *   mcpHeaders    http: [{ key, value }] sent on every request (auth)
 *   mcpCommand    stdio: the program to start
 *   mcpArgs       stdio: its arguments, one string, shell-style quoting
 *   mcpEnv        stdio: [{ key, value }] added to its environment
 *   mcpCwd        stdio: working directory (optional)
 *   mcpHiddenTools  names the user does not want used, comma separated
 */

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'Ternlux', version: '1.3.0' };
const REQUEST_TIMEOUT_MS = 60 * 1000;
const INIT_TIMEOUT_MS = 45 * 1000;
const IDLE_CLOSE_MS = 3 * 60 * 1000;
const STDERR_KEEP = 4000;
const MAX_TOOL_PAGES = 20;

// ── small helpers ──────────────────────────────────────────────────────────

/** [{key, value}] (or a plain object) → { key: value }, blank keys dropped. */
function pairs(list) {
  if (list && !Array.isArray(list) && typeof list === 'object') return { ...list };
  const out = {};
  for (const p of Array.isArray(list) ? list : []) {
    const k = String((p && p.key) || '').trim();
    if (k) out[k] = p.value == null ? '' : String(p.value);
  }
  return out;
}

/** 'run "my server" --flag' → ['run', 'my server', '--flag'] */
function splitArgs(text) {
  if (Array.isArray(text)) return text.map(String);
  const out = [];
  let cur = '';
  let quote = null;
  let any = false;
  for (const ch of String(text || '')) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch; any = true;
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur);
      cur = ''; any = false;
    } else {
      cur += ch; any = true;
    }
  }
  if (cur || any) out.push(cur);
  return out;
}

const hiddenSet = (config) => new Set(String((config && config.mcpHiddenTools) || '')
  .split(/[\s,]+/).map((s) => s.trim()).filter(Boolean));

/**
 * A desktop app started from the Dock or Finder gets a bare PATH, so `npx`,
 * `uvx` and `docker` are "not found" even though they work in Terminal. Add
 * the usual install folders after whatever PATH the app already has.
 */
function widenedPath(current) {
  const home = os.homedir();
  const extra = process.platform === 'win32'
    ? [path.join(process.env.APPDATA || '', 'npm')]
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', path.join(home, '.local/bin'),
      path.join(home, '.cargo/bin'), path.join(home, '.volta/bin'), path.join(home, '.bun/bin')];
  const parts = String(current || '').split(path.delimiter).filter(Boolean);
  for (const p of extra) if (p && !parts.includes(p)) parts.push(p);
  return parts.join(path.delimiter);
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function rpcErrorOf(msg) {
  const e = msg.error || {};
  const err = new Error(e.message || 'MCP server returned an error');
  err.code = e.code;
  err.data = e.data;
  return err;
}

/**
 * A tools/call result → the value a function works with. Structured content
 * when the tool returns it; otherwise the text parts, each parsed as JSON when
 * it is JSON (most servers put JSON in a text part). An error result throws.
 */
function toolValue(result, toolName = 'tool') {
  if (!result || typeof result !== 'object') return result;
  const content = Array.isArray(result.content) ? result.content : [];
  const texts = content.filter((c) => c && c.type === 'text').map((c) => String(c.text || ''));
  if (result.isError) {
    throw new Error(`MCP tool "${toolName}" failed: ${(texts.join(' ') || 'no details').slice(0, 500)}`);
  }
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  const parse = (t) => { try { return JSON.parse(t); } catch (_) { return t; } };
  const values = content.map((c) => {
    if (!c) return null;
    if (c.type === 'text') return parse(String(c.text || ''));
    if (c.type === 'resource' && c.resource) return c.resource.text != null ? parse(String(c.resource.text)) : { uri: c.resource.uri, mimeType: c.resource.mimeType };
    if (c.type === 'resource_link') return { uri: c.uri, name: c.name, mimeType: c.mimeType };
    return { type: c.type, mimeType: c.mimeType || null }; // image / audio: described, not inlined
  }).filter((v) => v !== null);
  if (values.length === 0) return null;
  return values.length === 1 ? values[0] : values;
}

// ── transports ─────────────────────────────────────────────────────────────

/** Newline-delimited JSON-RPC over a child process's stdio. */
class StdioTransport {
  constructor(config) {
    this.command = String(config.mcpCommand || '').trim();
    this.args = splitArgs(config.mcpArgs);
    this.env = pairs(config.mcpEnv);
    this.cwd = String(config.mcpCwd || '').trim() || undefined;
    this.stderr = '';
    this.onMessage = null;
    this.onClose = null;
    this.child = null;
  }

  async start() {
    if (!this.command) throw new Error('Enter the command that starts the MCP server.');
    const env = { ...process.env, ...this.env };
    env.PATH = widenedPath(env.PATH);
    await new Promise((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        env,
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        // npx, uvx and friends are .cmd shims on Windows, which only a shell runs.
        shell: process.platform === 'win32',
        windowsHide: true,
      });
      this.child = child;
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch (_) { continue; } // a log line on stdout
          if (this.onMessage) this.onMessage(msg);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        this.stderr = (this.stderr + chunk).slice(-STDERR_KEEP);
      });
      child.once('spawn', resolve);
      child.once('error', (err) => {
        const hint = err.code === 'ENOENT' ? ` "${this.command}" was not found. Use its full path, or install it.` : '';
        reject(new Error(`Could not start the MCP server: ${err.message}.${hint}`));
        if (this.onClose) this.onClose(err);
      });
      child.once('exit', (code, signal) => {
        this.child = null;
        if (this.onClose) {
          const tail = this.stderr.trim().split('\n').slice(-5).join('\n');
          this.onClose(new Error(`The MCP server stopped (${signal || `exit code ${code}`})${tail ? `: ${tail}` : ''}`));
        }
      });
    });
  }

  send(msg) {
    if (!this.child || !this.child.stdin.writable) throw new Error('The MCP server is not running.');
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  async close() {
    const child = this.child;
    if (!child) return;
    this.onClose = null;
    try { child.stdin.end(); } catch (_) { /* already closed */ }
    const killer = setTimeout(() => { try { child.kill('SIGTERM'); } catch (_) { /* gone */ } }, 1500);
    await new Promise((r) => { child.once('exit', r); setTimeout(r, 3000); });
    clearTimeout(killer);
    this.child = null;
  }
}

/** Streamable HTTP: one POST per message, reply as JSON or an event stream. */
class HttpTransport {
  constructor(config) {
    this.url = String(config.mcpUrl || '').trim();
    this.headers = pairs(config.mcpHeaders);
    this.sessionId = null;
    this.protocolVersion = null;
    this.onMessage = null;
    this.onClose = null;
  }

  async start() {
    if (!this.url) throw new Error('Enter the MCP server URL.');
    try { new URL(this.url); } catch (_) { throw new Error(`"${this.url}" is not a valid URL.`); }
  }

  async send(msg) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(msg), signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      throw new Error(`Could not reach the MCP server at ${this.url}: ${err.cause?.message || err.message}`);
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    try {
      if (res.status === 202 || res.status === 204) return;
      if (!res.ok) {
        const body = (await res.text().catch(() => '')).slice(0, 300);
        const err = new Error(res.status === 401 || res.status === 403
          ? `The MCP server refused the request (HTTP ${res.status}). Check the headers on this connection, such as Authorization.`
          : `The MCP server answered HTTP ${res.status}${body ? `: ${body}` : ''}`);
        err.status = res.status;
        throw err;
      }
      const type = res.headers.get('content-type') || '';
      if (type.includes('text/event-stream')) {
        await this.readStream(res, msg.id);
      } else {
        const text = await res.text();
        if (!text.trim()) return;
        const data = JSON.parse(text);
        for (const m of Array.isArray(data) ? data : [data]) if (this.onMessage) this.onMessage(m);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read events until the reply to `id` has arrived, then let the stream go. */
  async readStream(res, id) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let done = false;
    try {
      while (!done) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let cut;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const event = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const data = event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
          if (!data) continue;
          let m;
          try { m = JSON.parse(data); } catch (_) { continue; }
          if (this.onMessage) this.onMessage(m);
          if (id !== undefined && m && m.id === id && (m.result !== undefined || m.error !== undefined)) done = true;
        }
      }
    } finally {
      try { await reader.cancel(); } catch (_) { /* closed */ }
    }
  }

  async close() {
    // Ending the session is a courtesy; servers time sessions out anyway.
    if (!this.sessionId) return;
    try {
      await fetch(this.url, { method: 'DELETE', headers: { ...this.headers, 'Mcp-Session-Id': this.sessionId } });
    } catch (_) { /* gone */ }
    this.sessionId = null;
  }
}

// ── session ────────────────────────────────────────────────────────────────

class McpSession {
  constructor(config) {
    this.config = config || {};
    this.transport = this.config.mcpTransport === 'stdio' ? new StdioTransport(this.config) : new HttpTransport(this.config);
    this.pending = new Map();
    this.nextId = 1;
    this.serverInfo = null;
    this.instructions = '';
    this.closed = false;
    this.transport.onMessage = (m) => this.handle(m);
    this.transport.onClose = (err) => this.fail(err);
  }

  handle(msg) {
    if (!msg || typeof msg !== 'object') return;
    // A request from the server.
    if (msg.method && msg.id !== undefined) {
      const reply = msg.method === 'ping'
        ? { jsonrpc: '2.0', id: msg.id, result: {} }
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Ternlux does not support ${msg.method}` } };
      Promise.resolve().then(() => this.transport.send(reply)).catch(() => {});
      return;
    }
    if (msg.method) return; // a notification; nothing here needs one
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (msg.error) waiter.reject(rpcErrorOf(msg)); else waiter.resolve(msg.result);
  }

  fail(err) {
    this.closed = true;
    for (const w of this.pending.values()) w.reject(err || new Error('The MCP connection closed.'));
    this.pending.clear();
  }

  async request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.closed) throw new Error('The MCP connection is closed.');
    const id = this.nextId++;
    const reply = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    reply.catch(() => {});
    try {
      await this.transport.send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    } catch (err) {
      this.pending.delete(id);
      throw err;
    }
    try {
      return await withTimeout(reply, timeoutMs, `MCP ${method}`);
    } finally {
      this.pending.delete(id);
    }
  }

  notify(method, params) {
    return this.transport.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  async start() {
    await this.transport.start();
    let result;
    try {
      result = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      }, INIT_TIMEOUT_MS);
    } catch (err) {
      const tail = this.transport.stderr ? this.transport.stderr.trim().split('\n').slice(-5).join('\n') : '';
      await this.close();
      throw new Error(`${err.message}${tail && !err.message.includes(tail) ? `\n${tail}` : ''}`);
    }
    this.serverInfo = result.serverInfo || null;
    this.instructions = typeof result.instructions === 'string' ? result.instructions : '';
    if (this.transport instanceof HttpTransport) this.transport.protocolVersion = result.protocolVersion || PROTOCOL_VERSION;
    if (!result.capabilities || !result.capabilities.tools) {
      // Not fatal: some servers leave it out and still answer tools/list.
      this.noToolsCapability = true;
    }
    await this.notify('notifications/initialized');
    return this;
  }

  /** Every tool the server offers, minus the ones the user hid. */
  async listTools() {
    const hidden = hiddenSet(this.config);
    const tools = [];
    let cursor;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const res = await this.request('tools/list', cursor ? { cursor } : {});
      for (const t of (res && res.tools) || []) if (t && t.name && !hidden.has(t.name)) tools.push(t);
      cursor = res && res.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  /** The raw tools/call result. */
  async callToolRaw(name, args = {}) {
    if (hiddenSet(this.config).has(name)) throw new Error(`The tool "${name}" is turned off on this connection.`);
    return this.request('tools/call', { name, arguments: args || {} }, this.config.mcpTimeoutMs || REQUEST_TIMEOUT_MS * 5);
  }

  /** A tool's result as a value (see toolValue). */
  async callTool(name, args = {}) {
    return toolValue(await this.callToolRaw(name, args), name);
  }

  async close() {
    this.closed = true;
    this.fail(new Error('The MCP connection closed.'));
    await this.transport.close();
  }
}

// ── pool ───────────────────────────────────────────────────────────────────

const pool = new Map(); // key → { session: Promise<McpSession>, timer }

/** What decides whether a pooled session still matches the saved connection. */
function configKey(config) {
  const c = config || {};
  const shape = c.mcpTransport === 'stdio'
    ? ['stdio', c.mcpCommand, c.mcpArgs, JSON.stringify(pairs(c.mcpEnv)), c.mcpCwd]
    : ['http', c.mcpUrl, JSON.stringify(pairs(c.mcpHeaders))];
  return crypto.createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 16);
}

function touch(key) {
  const entry = pool.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => closeSession(key), IDLE_CLOSE_MS);
  if (entry.timer.unref) entry.timer.unref();
}

async function closeSession(key) {
  const entry = pool.get(key);
  if (!entry) return;
  pool.delete(key);
  clearTimeout(entry.timer);
  try { (await entry.session).close(); } catch (_) { /* never started */ }
}

/**
 * A started session for this connection, shared while it is in use. A session
 * whose server went away is replaced on the next call.
 */
async function sessionFor(connectionId, config) {
  const key = `${connectionId || 'adhoc'}:${configKey(config)}`;
  let entry = pool.get(key);
  if (entry) {
    const s = await entry.session.catch(() => null);
    if (!s || s.closed) { pool.delete(key); entry = null; } else s.config = config;
  }
  if (!entry) {
    // Drop older sessions of the same connection (its settings changed).
    for (const k of [...pool.keys()]) if (connectionId && k.startsWith(`${connectionId}:`)) closeSession(k);
    entry = { session: new McpSession(config).start(), timer: null };
    pool.set(key, entry);
    entry.session.catch(() => { if (pool.get(key) === entry) pool.delete(key); });
  }
  touch(key);
  const session = await entry.session;
  return session;
}

/**
 * The helper a generated function gets as `mcp` (workflow nodes) or from
 * ctx.mcp(connection) (chat): list the tools, call one.
 */
function helperFor(connectionId, config) {
  return {
    listTools: async () => (await sessionFor(connectionId, config)).listTools(),
    callTool: async (name, args = {}) => (await sessionFor(connectionId, config)).callTool(name, args),
    callToolRaw: async (name, args = {}) => (await sessionFor(connectionId, config)).callToolRaw(name, args),
  };
}

async function closeAll() {
  await Promise.all([...pool.keys()].map(closeSession));
}

/** Connect once, list the tools, disconnect — for Test connection. */
async function probe(config) {
  const session = await new McpSession(config).start();
  try {
    const tools = await session.listTools();
    return { serverInfo: session.serverInfo, instructions: session.instructions, tools };
  } finally {
    await session.close();
  }
}

// ── for the AI ─────────────────────────────────────────────────────────────

const TOOLS_TEXT_MAX = 14000;

/** The tool list as the prompts show it: name, description, input schema. */
function describeTools(tools, { max = TOOLS_TEXT_MAX } = {}) {
  const lines = [];
  let used = 0;
  let shown = 0;
  for (const t of tools || []) {
    const schema = t.inputSchema && t.inputSchema.properties ? t.inputSchema : null;
    const readOnly = t.annotations && t.annotations.readOnlyHint ? ' (read-only)' : '';
    const block = [
      `- ${t.name}${readOnly}: ${String(t.description || '').replace(/\s+/g, ' ').trim().slice(0, 400) || '(no description)'}`,
      schema ? `  arguments: ${JSON.stringify({ properties: schema.properties, required: schema.required || [] }).slice(0, 1200)}` : '  arguments: none',
    ].join('\n');
    if (used + block.length > max) break;
    lines.push(block);
    used += block.length;
    shown += 1;
  }
  const more = (tools || []).length - shown;
  if (more > 0) lines.push(`- …and ${more} more tool${more === 1 ? '' : 's'} not listed here (call mcp.listTools() to see them all).`);
  return lines.join('\n');
}

module.exports = {
  McpSession,
  sessionFor,
  helperFor,
  probe,
  closeAll,
  toolValue,
  describeTools,
  _internal: { splitArgs, pairs, widenedPath, configKey, pool },
};
