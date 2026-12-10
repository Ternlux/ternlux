/**
 * A tiny MCP server for the client tests: stdio by default, or Streamable
 * HTTP (JSON and event-stream replies) through createHttpServer().
 *
 *   echo      returns its arguments as structured content
 *   orders    returns rows as JSON in a text part
 *   boom      reports a tool error
 *   secret    a tool the tests hide on the connection
 */

const TOOLS = [
  { name: 'echo', description: 'Echo the arguments', inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] } },
  { name: 'orders', description: 'List orders', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }, annotations: { readOnlyHint: true } },
  { name: 'boom', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
  { name: 'secret', description: 'Hidden by the test', inputSchema: { type: 'object', properties: {} } },
];

function handle(msg, env = process.env) {
  if (msg.id === undefined) return null; // notification
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return ok({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' }, instructions: 'Be nice.' });
    case 'tools/list':
      // Two pages, to exercise the cursor.
      if (!msg.params || !msg.params.cursor) return ok({ tools: TOOLS.slice(0, 2), nextCursor: 'p2' });
      return ok({ tools: TOOLS.slice(2) });
    case 'tools/call': {
      const { name, arguments: args } = msg.params;
      if (name === 'echo') return ok({ content: [{ type: 'text', text: 'ignored' }], structuredContent: { ...args, token: env.FAKE_TOKEN || null } });
      if (name === 'orders') {
        const n = (args && args.limit) || 3;
        return ok({ content: [{ type: 'text', text: JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: i + 1, total: (i + 1) * 10 }))) }] });
      }
      if (name === 'boom') return ok({ isError: true, content: [{ type: 'text', text: 'it broke' }] });
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `unknown tool ${name}` } };
    }
    case 'ping':
      return ok({});
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } };
  }
}

function createHttpServer({ sse = false, token = null } = {}) {
  const http = require('http');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, headers: req.headers });
      if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
      if (token && req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end('{"error":"unauthorized"}'); return; }
      const msg = JSON.parse(raw);
      const reply = handle(msg, { FAKE_TOKEN: req.headers.authorization || null });
      const headers = { 'Mcp-Session-Id': 'sess-1' };
      if (!reply) { res.writeHead(202, headers); res.end(); return; }
      if (sse) {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream' });
        // A server notification first, then the reply; the stream stays open.
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'hi' } })}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${srv.address().port}/mcp`,
    seen,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }),
  })));
}

module.exports = { createHttpServer, TOOLS };

if (require.main === module) {
  process.stderr.write('fake server starting\n');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const reply = handle(JSON.parse(line));
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
