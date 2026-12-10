/**
 * MCP client (public/lib/mcpClient) and the "MCP server" connector: both
 * transports against a fake server, the result parsing, hidden tools, the
 * connection test, the AI reference and the `mcp` helper node code gets.
 *
 *   node --test testing/unit/mcpClient.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const mcpClient = require('../../public/lib/mcpClient');
const { completeApiConnector, connectorPlaceholderNames } = require('../../public/lib/apiConnectors');
const { createHttpServer } = require('./fixtures/fakeMcpServer');

const FAKE = path.join(__dirname, 'fixtures/fakeMcpServer.js');
const stdioConfig = (extra = {}) => ({
  mcpTransport: 'stdio', mcpCommand: process.execPath, mcpArgs: `"${FAKE}"`, mcpEnv: [{ key: 'FAKE_TOKEN', value: 't0k' }], ...extra,
});

test.after(() => mcpClient.closeAll());

test('splitArgs keeps quoted arguments together', () => {
  const { splitArgs } = mcpClient._internal;
  assert.deepStrictEqual(splitArgs('-y @x/server "/Users/me/my data" \'a b\' ""'), ['-y', '@x/server', '/Users/me/my data', 'a b', '']);
  assert.deepStrictEqual(splitArgs(''), []);
});

test('toolValue: structured content, JSON text, plain text and errors', () => {
  const { toolValue } = mcpClient;
  assert.deepStrictEqual(toolValue({ structuredContent: { a: 1 }, content: [{ type: 'text', text: 'x' }] }), { a: 1 });
  assert.deepStrictEqual(toolValue({ content: [{ type: 'text', text: '[{"id":1}]' }] }), [{ id: 1 }]);
  assert.strictEqual(toolValue({ content: [{ type: 'text', text: 'hello' }] }), 'hello');
  assert.deepStrictEqual(toolValue({ content: [{ type: 'text', text: '1' }, { type: 'image', mimeType: 'image/png', data: 'xx' }] }), [1, { type: 'image', mimeType: 'image/png' }]);
  assert.throws(() => toolValue({ isError: true, content: [{ type: 'text', text: 'bad' }] }, 't'), /MCP tool "t" failed: bad/);
});

test('stdio: starts the command, lists every page of tools, calls them, hides what the user turned off', async () => {
  const session = await new mcpClient.McpSession(stdioConfig({ mcpHiddenTools: 'secret' })).start();
  try {
    assert.strictEqual(session.serverInfo.name, 'fake');
    assert.strictEqual(session.instructions, 'Be nice.');
    const names = (await session.listTools()).map((t) => t.name);
    assert.deepStrictEqual(names, ['echo', 'orders', 'boom']);
    assert.deepStrictEqual(await session.callTool('echo', { msg: 'hi' }), { msg: 'hi', token: 't0k' }, 'env reaches the server');
    assert.deepStrictEqual(await session.callTool('orders', { limit: 2 }), [{ id: 1, total: 10 }, { id: 2, total: 20 }]);
    await assert.rejects(session.callTool('boom'), /it broke/);
    await assert.rejects(session.callTool('secret'), /turned off/);
    await assert.rejects(session.callTool('nope'), /unknown tool/);
  } finally {
    await session.close();
  }
});

test('stdio: a command that does not exist says so', async () => {
  await assert.rejects(new mcpClient.McpSession({ mcpTransport: 'stdio', mcpCommand: 'ternlux-no-such-command-xyz' }).start(), /not found|Could not start|stopped/);
});

for (const sse of [false, true]) {
  test(`http (${sse ? 'event stream' : 'JSON'} replies): session id, headers and tool calls`, async () => {
    const srv = await createHttpServer({ sse, token: 'abc' });
    try {
      const config = { mcpTransport: 'http', mcpUrl: srv.url, mcpHeaders: [{ key: 'Authorization', value: 'Bearer abc' }] };
      const session = await new mcpClient.McpSession(config).start();
      assert.strictEqual(session.transport.sessionId, 'sess-1');
      assert.strictEqual((await session.listTools()).length, 4);
      assert.deepStrictEqual(await session.callTool('echo', { msg: 'x' }), { msg: 'x', token: 'Bearer abc' });
      const later = srv.seen[srv.seen.length - 1].headers;
      assert.strictEqual(later['mcp-session-id'], 'sess-1');
      assert.ok(later['mcp-protocol-version']);
      await session.close();
      assert.strictEqual(srv.seen[srv.seen.length - 1].method, 'DELETE');

      await assert.rejects(new mcpClient.McpSession({ ...config, mcpHeaders: [] }).start(), /HTTP 401/);
    } finally {
      await srv.close();
    }
  });
}

test('sessions are pooled per connection and replaced when its settings change', async () => {
  const a = await mcpClient.sessionFor('conn1', stdioConfig());
  const b = await mcpClient.sessionFor('conn1', stdioConfig());
  assert.strictEqual(a, b);
  const c = await mcpClient.sessionFor('conn1', stdioConfig({ mcpEnv: [{ key: 'FAKE_TOKEN', value: 'new' }] }));
  assert.notStrictEqual(a, c);
  assert.deepStrictEqual(await c.callTool('echo', { msg: 'm' }), { msg: 'm', token: 'new' });
  const helper = mcpClient.helperFor('conn1', stdioConfig({ mcpEnv: [{ key: 'FAKE_TOKEN', value: 'new' }] }));
  assert.strictEqual((await helper.callTool('orders', {})).length, 3);
  await mcpClient.closeAll();
});

test('the MCP server connector: test connection, tool list for the AI, reference, no placeholders', async () => {
  const plugin = completeApiConnector(require('../../plugins/connectors/mcp-server'));
  const ok = await plugin.testConnection(stdioConfig());
  assert.ok(ok.success, ok.message);
  assert.match(ok.message, /Connected to "fake"\. 4 tools available: echo, orders, boom, secret/);
  const bad = await plugin.testConnection({ mcpTransport: 'http', mcpUrl: '' });
  assert.strictEqual(bad.success, false);

  const live = await plugin.getLiveContext(stdioConfig({ mcpHiddenTools: 'secret' }), { connectionId: 'live-test' });
  assert.match(live, /offers 3 tools/);
  assert.match(live, /- orders \(read-only\): List orders/);
  assert.match(live, /"required":\["msg"\]/);
  assert.match(live, /Be nice\./);

  const ref = plugin.describeReference({ mode: 'read', connectionName: 'My MCP' });
  assert.match(ref, /not a REST API/);
  assert.match(ref, /mcp\.callTool/);
  assert.match(plugin.describeReference({ mode: 'read', connectionName: 'My MCP', forCtx: true }), /ctx\.mcp\('My MCP'\)/);
  assert.deepStrictEqual(connectorPlaceholderNames(plugin), []);
  assert.strictEqual(typeof plugin.getTables, 'function');
  await mcpClient.closeAll();
});

test('node code gets an mcp helper for an MCP connection only', async () => {
  const { mcpHelperFor } = require('../../public/NodeExecution/ApiFetch');
  assert.strictEqual(mcpHelperFor('x', { baseUrl: 'https://a' }), undefined);
  const mcp = mcpHelperFor('node-conn', stdioConfig());
  const fetchData = async ({ mcp: m }) => m.callTool('orders', { limit: 4 });
  const rows = await fetchData({ mcp });
  assert.strictEqual(rows.length, 4);
  await mcpClient.closeAll();
});

test('node prompts for an MCP connection are MCP prompts: no axios, no URLs, the tool list', () => {
  const RestApi = require('../../public/ChatPrompts/RestApi');
  const RestApiWrite = require('../../public/ChatPrompts/RestApiWrite');
  const live = 'MCP server "shop" offers 1 tool:\n- list_orders (read-only): List orders';
  const read = RestApi.restApiAnalysisRequest({ userRequest: 'all orders', mcp: true, connectionName: 'Shop', liveContext: live, currentCollectionName: 'orders' });
  assert.match(read, /fetchData\(\{ mcp, tools \}\)/);
  assert.match(read, /list_orders \(read-only\)/);
  assert.match(read, /already writes the table "orders"/);
  assert.doesNotMatch(read, /\{\{BASE_URL\}\}|REST API integration expert/);
  const write = RestApiWrite.restApiWriteRequest({ userRequest: 'notes', connectionName: 'Shop', mcp: true, liveContext: live, sourceColumns: [{ name: 'customer_id' }] });
  assert.match(write, /sendBatch\(\{ mcp, rows/);
  assert.match(write, /- customer_id/);
  assert.doesNotMatch(write, /\{\{BASE_URL\}\}/);
  // A REST connection still gets the REST prompt.
  assert.match(RestApi.restApiAnalysisRequest({ userRequest: 'x' }), /REST API integration expert/);
});

test('the chat approval card names MCP tools that can write', async () => {
  const { _mcpWriteWarning } = require('../../public/chat/chatAssistant');
  const helpers = { mcpFor: async () => ({ listTools: async () => [
    { name: 'list_orders', annotations: { readOnlyHint: true } },
    { name: 'update_order_status' },
  ] }) };
  const reads = "async function t(r, ctx) { return ctx.mcp('Shop').callTool('list_orders', {}); }";
  assert.strictEqual(await _mcpWriteWarning(reads, helpers), '');
  const writes = "async function t(r, ctx) { const m = ctx.mcp('Shop'); await m.callTool('list_orders'); return m.callTool('update_order_status', { order_id: 1 }); }";
  assert.match(await _mcpWriteWarning(writes, helpers), /can change data on Shop: update_order_status/);
  const dynamic = "async function t(r, ctx) { const name = 'x'; return ctx.mcp('Shop').callTool(name, {}); }";
  assert.match(await _mcpWriteWarning(dynamic, helpers), /a tool chosen at run time/);
  assert.strictEqual(await _mcpWriteWarning('async function t(r, ctx) { return ctx.axios.get("x"); }', helpers), '');
});
