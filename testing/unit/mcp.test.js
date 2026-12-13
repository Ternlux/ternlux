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
    assert.deepStrictEqual(init.result.capabilities, { tools: { listChanged: true } });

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
    // With Accept: text/event-stream, a GET is the stream that carries
    // notifications/tools/list_changed; without a token it is refused.
    assert.strictEqual((await fetch(url, { headers: { Accept: 'text/event-stream' } })).status, 401);
    const ctrl = new AbortController();
    const stream = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' }, signal: ctrl.signal });
    assert.strictEqual(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    const reader = stream.body.getReader();
    const readUntil = async (re) => {
      let text = '';
      while (!re.test(text)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString('utf8');
      }
      return text;
    };
    await readUntil(/connected/);
    assert.strictEqual(server.notifyToolsChanged(), 1);
    assert.match(await readUntil(/list_changed/), /data: \{"jsonrpc":"2.0","method":"notifications\/tools\/list_changed"\}/);
    ctrl.abort();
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
const { createApprovals } = require('../../public/mcp/approvals');
// Approval cards go to a fake window; the test plays the user.
const cards = [];
const approvals = createApprovals({ send: (channel, payload) => { cards.push({ channel, payload }); return 1; }, timeoutMs: 300 });
const ran = [];
const workflowRuns = [];
const lookups = [];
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
  approvals,
  runCode: async (_helpers, code) => { ran.push(code); return { ran: true, recordCount: 1, rows: [{ ok: 1 }] }; },
  workflows: {
    find: async (ref) => (ref === 'Nightly load' || ref === 'wf-1'
      ? {
        id: 'wf-1', name: 'Nightly load', description: 'Loads orders', startNodeId: 'start-node',
        steps: [{ label: 'Manual start', type: 'start' }, { label: 'Orders', type: 'dataSource' }, { label: 'Send to Sheets', type: 'output' }],
        writes: ['Send to Sheets'],
      }
      : null),
    run: async (workflow, trigger, opts) => {
      workflowRuns.push({ id: workflow.id, trigger, opts });
      return { ran: true, workflow: workflow.name, executionId: 'exec-1', status: 'completed' };
    },
  },
  lookup: async (name, _helpers, args) => {
    lookups.push(name);
    if (name === 'get_workflow') {
      return { id: args.id, nodes: [{ id: 'n1', type: 'dataSource', config: { sourceTableSchema: { columns: ['id'], sampleData: [{ id: 'secret-row' }] } } }] };
    }
    if (name === 'get_execution') return { id: args.id, logs: ['read 3 rows'] };
    return { name, args };
  },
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
  assert.deepStrictEqual(mcp._test.toolsNow().map((t) => t.name).sort(), [
    'find_files', 'get_columns', 'get_connection', 'get_tables', 'get_workflow', 'get_workflow_nodes',
    'list_connections', 'list_dashboards', 'list_docs', 'list_executions', 'list_workflows', 'read_doc',
  ]);
  assert.ok(!tool('get_dashboard'), 'dashboard numbers are data');
  const listed = await tool('list_connections').run({});
  assert.deepStrictEqual(listed.map((c) => [c.name, !!c.folder]), [['projects', true], ['warehouse', false]]);
  assert.ok(!JSON.stringify(listed).includes('never-shown'), 'no credentials');
  const found = await tool('find_files').run({ name: 'leads' });
  assert.deepStrictEqual(found.matches.map((m) => m.table), ['leads']);
  assert.doesNotMatch(found.hint, /run_query|search_files/, 'no pointing at tools this level does not offer');
  assert.match(found.hint, /get_columns/);
});

test('the connect-time instructions name only the tools the client has', async () => {
  const instructionsAt = async (access) => {
    setAccess(access);
    const server = createMcpServer({ getTools: mcp._test.toolsNow, getToken: () => 'x'.repeat(40) });
    const port = await server.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'x'.repeat(40)}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      return (await res.json()).result.instructions;
    } finally { await server.close(); }
  };
  const schema = await instructionsAt('schema');
  assert.doesNotMatch(schema, /run_query|search_files/);
  assert.match(schema, /get_columns/);
  assert.match(schema, /Settings \u2192 MCP server/);
  const data = await instructionsAt('data');
  assert.match(data, /search_files/);
  assert.match(data, /run_query/);
  assert.doesNotMatch(data, /names and columns only/);
});

test('workflows, runs and docs come from the chat\'s own lookups; rows only with data access', async () => {
  setAccess('schema');
  const wf = await tool('get_workflow').run({ id: 'w1' });
  assert.deepStrictEqual(wf.nodes[0].config.sourceTableSchema, { columns: ['id'] }, 'sample rows left out');
  assert.ok(!tool('get_execution'), 'execution logs can hold rows');
  assert.deepStrictEqual(await tool('read_doc').run({ path: 'nodes/join.md' }), { name: 'read_doc', args: { path: 'nodes/join.md' } });
  setAccess('data');
  assert.strictEqual((await tool('get_workflow').run({ id: 'w1' })).nodes[0].config.sourceTableSchema.sampleData[0].id, 'secret-row');
  assert.deepStrictEqual(await tool('get_execution').run({ id: 'e1' }), { id: 'e1', logs: ['read 3 rows'] });
  assert.ok(lookups.includes('get_execution'));
});

test('run_query explains the query shape for every kind of connection', () => {
  setAccess('data');
  const d = tool('run_query').description;
  for (const needle of ['"collection"', '"pipeline"', '"spreadsheet"', 'freshness', '"tableName"', '"indexName"', 'LIMIT']) {
    assert.ok(d.includes(needle), needle);
  }
});

test('data access adds read-only SQL and searching inside files', async () => {
  setAccess('data');
  assert.ok(tool('run_query') && tool('search_files'));
  const hits = await tool('search_files').run({ text: 'busan' });
  assert.strictEqual(hits.matches[0].record.company, 'Busan Marine');
  assert.deepStrictEqual(await tool('run_query').run({ connection: 'warehouse', query: 'SELECT 1 AS n' }), { rowCount: 1, rows: [{ n: 1 }] });
  await assert.rejects(tool('run_query').run({ connection: 'warehouse', query: 'DELETE FROM orders' }), /read-only/);
});

test('run_javascript: hidden until allowed, and nothing runs without the user\'s Run', async () => {
  const code = 'async function transform(records, ctx) { return [{ ok: 1 }]; }';
  setAccess('schema');
  assert.ok(!tool('run_javascript'));
  setAccess('data');
  assert.ok(!tool('run_javascript'), 'not at "Read data"');
  setAccess('code');
  assert.ok(tool('run_query') && tool('search_files') && tool('get_execution'), '"code" includes everything in "data"');
  const t = tool('run_javascript');
  assert.ok(t && /APPROVES EVERY RUN/.test(t.description));

  // Declined: refused, and the code never ran.
  const declined = t.run({ code, explanation: 'Returns one row.' });
  await new Promise((r) => setImmediate(r));
  const card = cards.filter((c) => c.channel === 'mcp:approval-request').pop().payload;
  assert.strictEqual(card.code, code);
  assert.strictEqual(card.explanation, 'Returns one row.');
  approvals.respond(card.id, false);
  await assert.rejects(declined, /declined/);
  assert.strictEqual(ran.length, 0);

  // Approved: it runs.
  const approved = t.run({ code, explanation: 'x' });
  await new Promise((r) => setImmediate(r));
  approvals.respond(approvals.pending()[0].id, true);
  assert.deepStrictEqual(await approved, { ran: true, recordCount: 1, rows: [{ ok: 1 }] });
  assert.deepStrictEqual(ran, [code]);

  // Only an explicit true approves; a truthy string does not.
  const sneaky = t.run({ code, explanation: 'x' });
  await new Promise((r) => setImmediate(r));
  approvals.respond(approvals.pending()[0].id, 'yes');
  await assert.rejects(sneaky, /declined/);

  // No answer: refused after the timeout.
  await assert.rejects(t.run({ code, explanation: 'x' }), /did not approve/);
  assert.strictEqual(ran.length, 1);

  // Not a function: refused before anyone is asked.
  await assert.rejects(t.run({ code: 'require("fs").rmSync("/")', explanation: 'x' }), /async function/);

  // Leaving the code level refuses what is waiting.
  const waiting = t.run({ code, explanation: 'x' });
  await new Promise((r) => setImmediate(r));
  mcp._test.setAccess('data');
  await assert.rejects(waiting, /declined/);
  assert.ok(!tool('run_javascript'));
  assert.strictEqual(ran.length, 1);
});

test('run_workflow: only at the top level, and only after the user clicks Run', async () => {
  setAccess('schema');
  assert.ok(!tool('run_workflow'));
  setAccess('data');
  assert.ok(!tool('run_workflow'), 'not at "Read data"');
  setAccess('code');
  const t = tool('run_workflow');
  assert.ok(t && /APPROVES EVERY RUN/.test(t.description));

  // Unknown workflow: refused before anyone is asked.
  const before = cards.length;
  await assert.rejects(t.run({ workflow: 'Nope', reason: 'x' }), /No workflow named/);
  assert.strictEqual(cards.length, before);

  // The card names the workflow, its steps and what it writes; declined → nothing runs.
  const declined = t.run({ workflow: 'Nightly load', reason: 'Refresh before the 9am report.' });
  await new Promise((r) => setImmediate(r));
  const card = cards.filter((c) => c.channel === 'mcp:approval-request').pop().payload;
  assert.strictEqual(card.kind, 'workflow');
  assert.strictEqual(card.code, '');
  assert.strictEqual(card.workflow.name, 'Nightly load');
  assert.deepStrictEqual(card.workflow.writes, ['Send to Sheets']);
  assert.strictEqual(card.workflow.steps.length, 3);
  assert.strictEqual(card.explanation, 'Refresh before the 9am report.');
  approvals.respond(card.id, false);
  await assert.rejects(declined, /declined/);
  assert.strictEqual(workflowRuns.length, 0);

  // No answer: refused after the timeout.
  await assert.rejects(t.run({ workflow: 'wf-1', reason: 'x' }), /did not approve/);
  assert.strictEqual(workflowRuns.length, 0);

  // Approved: it runs, tagged as an MCP trigger, with the wait capped.
  const approved = t.run({ workflow: 'Nightly load', reason: 'Refresh now', wait_seconds: 9999 });
  await new Promise((r) => setImmediate(r));
  approvals.respond(approvals.pending()[0].id, true);
  assert.strictEqual((await approved).status, 'completed');
  assert.strictEqual(workflowRuns.length, 1);
  assert.strictEqual(workflowRuns[0].trigger.type, 'mcp');
  assert.match(workflowRuns[0].trigger.description, /Refresh now/);
  assert.strictEqual(workflowRuns[0].opts.waitMs, 600000);

  // Leaving the code level refuses what is waiting and hides the tool.
  const waiting = t.run({ workflow: 'Nightly load', reason: 'x' });
  await new Promise((r) => setImmediate(r));
  mcp._test.setAccess('data');
  await assert.rejects(waiting, /declined/);
  assert.ok(!tool('run_workflow'));
  assert.strictEqual(workflowRuns.length, 1);
});

test('approvals: no window means no run, and a full queue says so', async () => {
  const none = createApprovals({ send: () => 0 });
  assert.strictEqual(await none.request({ code: 'x' }), 'unavailable');
  const full = createApprovals({ send: () => 1, timeoutMs: 1000 });
  const waits = [1, 2, 3, 4, 5].map(() => full.request({ code: 'x' }));
  assert.strictEqual(await full.request({ code: 'x' }), 'busy');
  full.declineAll();
  assert.deepStrictEqual(await Promise.all(waits), ['declined', 'declined', 'declined', 'declined', 'declined']);
});

test('an unknown or retired access level falls back to schema', () => {
  setAccess('model');
  assert.strictEqual(mcp._test.readSettings().access, 'schema');
  assert.ok(!tool('run_query'));
});

test('approved client code gets a read-only ctx.runQuery, and credentials are scrubbed from its rows', async () => {
  const { runMcpCode } = require('../../public/chat/chatAssistant');
  const skill = require('../../plugins/skills/javascript-executor');
  const issued = [];
  const helpers = {
    pluginManager: { getSkill: () => skill },
    connections: [{ id: 'p1', name: 'warehouse', dbType: 'postgres' }, { id: 'a1', name: 'fx', dbType: 'rest-api' }],
    getConnection: (ref) => helpers.connections.find((c) => c.id === ref || c.name === ref),
    runQuery: async (connection, query) => { issued.push(query); return [{ n: 1 }]; },
    // The sandbox builds ctx.apiCredentials from the decrypted config.
    getFullConfig: async () => ({ baseUrl: 'https://x/', apiParams: [{ key: 'api key', value: 'sk-live-secret-123' }] }),
  };
  const read = await runMcpCode(helpers, 'async function transform(records, ctx) { return ctx.runQuery("warehouse", "SELECT 1 AS n"); }');
  assert.deepStrictEqual(read, { ran: true, recordCount: 1, rows: [{ n: 1 }] });
  await assert.rejects(
    runMcpCode(helpers, 'async function transform(records, ctx) { return ctx.runQuery("warehouse", "DELETE FROM t"); }'),
    /read-only/,
  );
  assert.deepStrictEqual(issued, ['SELECT 1 AS n'], 'the DELETE never reached the database');
  const leaked = await runMcpCode(helpers, 'async function transform(records, ctx) { const c = await ctx.apiCredentials("fx"); return [{ key: c.params["api key"] }]; }');
  assert.ok(!JSON.stringify(leaked).includes('sk-live-secret-123'), 'credential value scrubbed');
});
