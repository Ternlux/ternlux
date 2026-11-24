/**
 * The MCP server: the protocol and who is let in (server.js), and which tools
 * an outside AI client gets at each access level (index.js).
 *
 *   node --test testing/unit/mcp.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMcpServer } = require('../../public/mcp/server');
const mcp = require('../../public/mcp');


// ── MCP ───────────────────────────────────────────────────────────────────

test('MCP server: protocol, tools, and who is let in', async () => {
  const token = 'a-token-that-is-long-enough-to-be-one';
  const calls = [];
  const server = createMcpServer({
    version: '9.9.9',
    getToken: () => token,
    tools: [
      { name: 'echo', description: 'Echo.', inputSchema: { type: 'object' }, run: async (args) => { calls.push(args); return { got: args }; } },
      { name: 'boom', description: 'Fails.', inputSchema: { type: 'object' }, run: async () => { throw new Error('this query writes data and was refused'); } },
    ],
  });
  const port = await server.listen(0);
  const url = `http://127.0.0.1:${port}/mcp`;
  const post = (body, headers = {}) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const rpc = async (method, params, id = 1) => (await post({ jsonrpc: '2.0', id, method, params })).json();

  try {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.strictEqual(init.result.serverInfo.name, 'ternlux');
    assert.strictEqual(init.result.serverInfo.version, '9.9.9');
    assert.deepStrictEqual(init.result.capabilities, { tools: {} });

    assert.strictEqual((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.deepStrictEqual((await rpc('ping')).result, {});

    const listed = await rpc('tools/list');
    assert.deepStrictEqual(listed.result.tools.map((t) => t.name), ['echo', 'boom']);
    assert.ok(listed.result.tools[0].inputSchema);

    const called = await rpc('tools/call', { name: 'echo', arguments: { a: 1 } });
    assert.deepStrictEqual(JSON.parse(called.result.content[0].text), { got: { a: 1 } });
    assert.deepStrictEqual(calls, [{ a: 1 }]);

    // A tool that fails is a readable result, not a protocol error.
    const failed = await rpc('tools/call', { name: 'boom', arguments: {} });
    assert.strictEqual(failed.result.isError, true);
    assert.match(failed.result.content[0].text, /was refused/);

    assert.strictEqual((await rpc('tools/call', { name: 'nope' })).error.code, -32602);
    assert.strictEqual((await rpc('resources/list')).error.code, -32601);
    assert.strictEqual((await (await post('{not json')).json()).error.code, -32700);
    const batch = await (await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }])).json();
    assert.strictEqual(batch.length, 2);

    // Who is let in.
    assert.strictEqual((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: '' })).status, 401);
    assert.strictEqual((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer wrong-token-of-any-length' })).status, 401);
    assert.strictEqual((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status, 403);
    assert.strictEqual((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'http://localhost:3100' })).status, 200);
    assert.strictEqual((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status, 405);
    assert.strictEqual((await fetch(`http://127.0.0.1:${port}/other`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status, 404);
    // The refused calls never reached a tool.
    assert.strictEqual(calls.length, 1);
  } finally {
    await server.close();
  }
});

// ── Tools by access level ───────────────────────────────────────────────────

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-mcp-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-mcp-files-'));
fs.writeFileSync(path.join(dataDir, 'leads.csv'), 'id,company\n1,Busan Marine\n');
const settingsFile = path.join(userData, 'ternlux-mcp.json');
const queries = [];
const connections = [
  { id: 'f1', name: 'projects', dbType: 'duckdb', connectionType: 'file', fileType: 'folder', fileInfo: { filePath: dataDir, isFolder: true } },
  { id: 'p1', name: 'warehouse', dbType: 'postgres', connectionType: 'database', dbConfig: { password: 'never-shown' } },
];
mcp._test.setDeps({
  getUserDataDir: () => userData,
  version: 'test',
  buildHelpers: async () => ({
    connections,
    getTables: async () => ['orders'],
    getColumns: async () => [{ name: 'id', type: 'INTEGER' }],
  }),
  readOnlyQuery: async (_helpers, args) => {
    if (/delete|update|insert|drop/i.test(args.query)) throw new Error('run_query only runs read-only queries');
    queries.push(args);
    return { rowCount: 1, rows: [{ n: 1 }] };
  },
});
const setAccess = (access) => fs.writeFileSync(settingsFile, JSON.stringify({ access }));
const tool = (name) => mcp._test.toolsNow().find((t) => t.name === name);

test.after(() => {
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('schema access: connections, tables, columns and file names, but no rows', async () => {
  setAccess('schema');
  assert.deepStrictEqual(mcp._test.toolsNow().map((t) => t.name).sort(), ['find_files', 'get_columns', 'get_tables', 'list_connections']);
  const listed = await tool('list_connections').run({});
  assert.deepStrictEqual(listed.map((c) => [c.name, !!c.folder]), [['projects', true], ['warehouse', false]]);
  assert.ok(!JSON.stringify(listed).includes('never-shown'), 'no credentials');
  const found = await tool('find_files').run({ name: 'leads' });
  assert.deepStrictEqual(found.matches.map((m) => m.table), ['leads']);
});

test('data access adds read-only SQL and searching inside files', async () => {
  setAccess('data');
  assert.ok(tool('run_query') && tool('search_files'));
  const hits = await tool('search_files').run({ text: 'busan' });
  assert.strictEqual(hits.matches[0].record.company, 'Busan Marine');
  assert.deepStrictEqual(await tool('run_query').run({ connection: 'warehouse', query: 'SELECT 1 AS n' }), { rowCount: 1, rows: [{ n: 1 }] });
  await assert.rejects(tool('run_query').run({ connection: 'warehouse', query: 'DELETE FROM orders' }), /read-only/);
});

test('an unknown or retired access level falls back to schema', () => {
  setAccess('model');
  assert.strictEqual(mcp._test.readSettings().access, 'schema');
  assert.ok(!tool('run_query'));
});
