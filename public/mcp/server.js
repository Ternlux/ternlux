/**
 * Ternlux MCP server.
 *
 * Lets an outside AI client (Claude Desktop, Claude Code, Cursor, …) use the
 * same data surface the app's own JavaScript steps get through `ctx` — the
 * saved connections, their tables and columns, read-only queries — plus the
 * chat's local-file tools, as Model Context Protocol tools:
 *
 *   list_connections   ← ctx.connections
 *   get_tables         ← ctx.getTables
 *   get_columns        ← ctx.getColumns
 *   find_files         ← the chat's find_files (folder and file connections)
 *   search_files       ← the chat's search_files
 *   run_query          ← ctx.runQuery, READ-ONLY
 *
 * Which of these a client gets is the user's choice (./index.js: access level).
 *
 * What it deliberately does NOT expose: credentials (ctx.apiCredentials), the
 * user's AI key (ctx.askAi), arbitrary HTTP (ctx.axios), or anything that
 * writes. A client gets rows and schemas, never secrets.
 *
 * Transport is MCP's Streamable HTTP, answered as plain JSON: one POST, one
 * JSON-RPC reply. That is the whole protocol this needs, so it is written
 * here directly rather than pulling in an SDK.
 *
 * It is a door into the user's databases, so:
 *   - OFF by default; the user turns it on in Settings → MCP server.
 *   - Listens on 127.0.0.1 only — never the network.
 *   - Every request needs the bearer token generated for this install.
 *   - A browser page cannot call it: requests carrying a non-local Origin are
 *     refused (DNS-rebinding protection).
 */

const http = require('http');
const crypto = require('crypto');

const PROTOCOL_VERSION = '2025-03-26';
const MAX_BODY_BYTES = 1024 * 1024;

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

/** Constant-time comparison, so the token cannot be guessed a byte at a time. */
function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const isLocalOrigin = (origin) => {
  if (!origin) return true; // non-browser clients send none
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch (_) {
    return false;
  }
};

/**
 * @param {object}   options
 * @param {Array<{ name, description, inputSchema, run: (args) => Promise<any> }>} [options.tools]
 * @param {function} [options.getTools] () => the tools available right now (instead of `tools`)
 * @param {function} options.getToken   () => the current bearer token
 * @param {string}   options.version
 */
function createMcpServer({ tools, getTools, getToken, version = '0.0.0' }) {
  // `getTools` is read per request, so changing the access level takes effect at once.
  const current = () => (getTools ? getTools() : tools);

  async function handleRpc(message) {
    const available = current();
    const byName = new Map(available.map((tool) => [tool.name, tool]));
    const { id, method, params } = message || {};
    const isNotification = id === undefined || id === null;
    if (typeof method !== 'string') return rpcError(id, -32600, 'Invalid request');

    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'ternlux', version },
        instructions: 'Read-only access to the connections saved in Ternlux. Call list_connections first. '
          + 'For local files, find_files and search_files cover folder and file connections, including nested folders; '
          + 'query a file with run_query on its connection, naming the table find_files returned.',
      });
    }
    if (method.startsWith('notifications/')) return null;
    if (method === 'ping') return rpcResult(id, {});
    if (method === 'tools/list') {
      return rpcResult(id, {
        tools: available.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
      });
    }
    if (method === 'tools/call') {
      const tool = byName.get(params && params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params && params.name}`);
      try {
        const result = await tool.run((params && params.arguments) || {});
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      } catch (err) {
        // A failed tool is a RESULT the model should read, not a protocol error.
        return rpcResult(id, { content: [{ type: 'text', text: String(err && err.message ? err.message : err) }], isError: true });
      }
    }
    return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }

  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(text);
    };

    if (!isLocalOrigin(req.headers.origin)) return send(403, rpcError(null, -32000, 'Forbidden origin'));
    if ((req.url || '').split('?')[0] !== '/mcp') return send(404, rpcError(null, -32000, 'Not found'));
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ') || !tokenMatches(auth.slice(7), getToken())) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return send(401, rpcError(null, -32001, 'Missing or wrong token'));
    }
    // No server-initiated stream is offered, which the spec answers with 405.
    if (req.method !== 'POST') return send(405, rpcError(null, -32000, 'Use POST'));

    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      let message;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (_) {
        return send(400, rpcError(null, -32700, 'Parse error'));
      }
      try {
        if (Array.isArray(message)) {
          const replies = (await Promise.all(message.map(handleRpc))).filter(Boolean);
          return replies.length ? send(200, replies) : send(202);
        }
        const reply = await handleRpc(message);
        return reply ? send(200, reply) : send(202);
      } catch (err) {
        return send(500, rpcError(message && message.id, -32603, 'Internal error'));
      }
    });
    return undefined;
  });

  return {
    /** Start listening on 127.0.0.1. Resolves with the port actually bound. */
    listen: (port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(server.address().port);
      });
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

module.exports = { createMcpServer, PROTOCOL_VERSION };
