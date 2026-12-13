/**
 * JavaScript runs outside a workflow: recorded as their own execution
 * (public/NodeExecution/jsExecution.js), every ctx.axios request logged with
 * credential values left out (javascript-executor/lib/http.js), and no way to
 * the network except ctx.axios (javascript-executor/lib/compile.js).
 *
 *   node --test testing/unit/jsExecution.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const axios = require('axios');
const Datastore = require('@seald-io/nedb');

const { withJsExecution } = require('../../public/NodeExecution/jsExecution');
const { logStep, createExecutionSink, runWithExecutionLog } = require('../../public/NodeExecution/executionLog');
const skill = require('../../plugins/skills/javascript-executor');
const { compileTransform, checkSource } = require('../../plugins/skills/javascript-executor/lib/compile');
const { makeRedactor } = require('../../plugins/skills/javascript-executor/lib/http');

const SECRET = 'sk_live_abcdef123456';
// Saved on a DIFFERENT connection, never requested through ctx.apiCredentials.
const OTHER_SAVED = 'warehouse pass 99';
const SAVED_VALUES = [SECRET, OTHER_SAVED];

let server;
let base;
const seen = [];

test.before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body });
      if (req.url.startsWith('/fail')) { res.writeHead(401); res.end('{"error":"no"}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 1, echoed: req.url }, { id: 2 }]));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

function memoryDb() {
  const dbs = {};
  return (name) => {
    if (!dbs[name]) dbs[name] = new Datastore({ inMemoryOnly: true });
    return dbs[name];
  };
}

function helpersWithCredentials() {
  const connections = [{ id: 'c1', name: 'shop api', dbType: 'rest-api', dbCategory: 'API', dbConfig: {} }];
  return {
    connections,
    axios,
    logStep,
    savedCredentialValues: () => SAVED_VALUES,
    getFullConfig: async () => ({
      baseUrl: base,
      apiParams: [{ key: 'api key', value: SECRET }],
    }),
  };
}

const CODE = `async function transform(records, ctx) {
  const { baseUrl, params } = await ctx.apiCredentials('shop api');
  const res = await ctx.axios.get(baseUrl + '/orders/' + params['api key'], {
    params: { status: 'open', access_key: params['api key'], note: 'key=' + params['api key'] },
    headers: { Authorization: 'Bearer ' + params['api key'] },
  });
  await ctx.axios.post(baseUrl + '/notes', { text: 'hi', token: params['api key'], who: 'me', api_key: 'not-saved-1234', pw: 'warehouse pass 99' })
  await ctx.axios.get(baseUrl + '/search', { params: { q: 'warehouse pass 99' } })
  try { await ctx.axios.get(baseUrl + '/fail') } catch (e) {}
  ctx.log('got', res.data.length, 'rows with', params['api key']);
  return res.data;
}`;

test('a run is recorded as its own JavaScript execution with its requests', async () => {
  const getDb = memoryDb();
  const rows = await withJsExecution(
    { getDb, source: 'chat', title: 'Open orders', code: CODE, secretValues: SAVED_VALUES },
    () => skill.runTransformFunction({ transformFunction: CODE, helpers: helpersWithCredentials() }),
  );
  assert.strictEqual(rows.length, 2);
  // The API really got the key; only the log is redacted.
  assert.ok(seen.some((r) => r.headers.authorization === `Bearer ${SECRET}`));

  const [ex] = await getDb('executions').findAsync({});
  assert.strictEqual(ex.kind, 'javascript');
  assert.strictEqual(ex.status, 'completed');
  assert.strictEqual(ex.trigger.type, 'chat');
  assert.strictEqual(ex.workflowName, 'Open orders');
  assert.strictEqual(ex.results.totalRecordsProcessed, 2);
  assert.match(ex.code, /ctx\.axios\.get/);

  const requests = ex.logs.filter((l) => l.detail && l.detail.kind === 'http');
  assert.strictEqual(requests.length, 4);
  const [get, post, search, fail] = requests;
  assert.strictEqual(get.detail.method, 'GET');
  assert.strictEqual(get.detail.status, 200);
  assert.match(get.detail.url, /\/orders\/\[redacted\]/);
  assert.match(get.detail.params, /"status":"open"/);
  assert.match(get.detail.params, /"access_key":"\[redacted\]"/);
  assert.match(get.detail.params, /"note":"key=\[redacted\]"/);
  assert.match(get.detail.headers, /Authorization/);
  assert.strictEqual(post.detail.method, 'POST');
  assert.match(post.detail.body, /"text":"hi"/);
  assert.match(post.detail.body, /"token":"\[redacted\]"/);
  // Matching is on saved values, not field names: an unsaved value under a
  // credential-looking name is logged; a saved value under any name is not.
  assert.match(post.detail.body, /"api_key":"not-saved-1234"/);
  assert.match(post.detail.body, /"pw":"\[redacted\]"/);
  // Another connection's saved value, sent URL-encoded in the query string.
  assert.match(search.detail.url, /\/search$/);
  assert.match(search.detail.params, /"q":"\[redacted\]"/);
  assert.match(ex.code, /'pw': '\[redacted\]'|pw: '\[redacted\]'/);
  assert.strictEqual(fail.level, 'error');
  assert.strictEqual(fail.detail.status, 401);
  assert.ok(ex.logs.some((l) => l.detail && l.detail.kind === 'log' && /got 2 rows/.test(l.message)));

  // Nothing written anywhere in the record holds the credential.
  for (const v of SAVED_VALUES) {
    for (const form of [v, encodeURIComponent(v), encodeURIComponent(v).replace(/%20/g, '+')]) {
      assert.ok(!JSON.stringify(ex).includes(form), `a saved value reached the execution record: ${form}`);
    }
  }
});

test('a failed run is recorded as failed and the error still reaches the caller', async () => {
  const getDb = memoryDb();
  const code = 'async function transform(records, ctx) { throw new Error("boom") }';
  await assert.rejects(
    withJsExecution({ getDb, source: 'mcp', title: 'x', code },
      () => skill.runTransformFunction({ transformFunction: code, helpers: helpersWithCredentials() })),
    /boom/,
  );
  const [ex] = await getDb('executions').findAsync({});
  assert.strictEqual(ex.status, 'failed');
  assert.strictEqual(ex.trigger.type, 'mcp');
  assert.match(ex.error.message, /boom/);
});

test('inside a workflow run no second execution is made; requests go to the node', async () => {
  const getDb = memoryDb();
  const db = getDb('executions');
  await db.insertAsync({ executionId: 'wf1', logs: [] });
  const sink = createExecutionSink(db, 'wf1');
  await runWithExecutionLog(sink, 'node-7', () => withJsExecution(
    { getDb, source: 'chat', code: CODE },
    () => skill.runTransformFunction({ transformFunction: CODE, helpers: helpersWithCredentials() }),
  ));
  await sink.flush();
  const all = await db.findAsync({});
  assert.strictEqual(all.length, 1);
  assert.ok(all[0].logs.some((l) => l.nodeId === 'node-7' && l.detail && l.detail.kind === 'http'));
});

test('only ctx.axios reaches the network', async () => {
  const refused = [
    "async function t(r, ctx) { const h = require('https'); }",
    "async function t(r, ctx) { await fetch('http://x') }",
    "async function t(r, ctx) { return process.env }",
    "async function t(r, ctx) { return globalThis.fetch }",
    "async function t(r, ctx) { return (async () => {}).constructor('return 1')() }",
    "async function t(r, ctx) { return r['constructor'] }",
    "async function t(r, ctx) { return new Function('return this')() }",
    "async function t(r, ctx) { return await import('node:http') }",
  ];
  for (const code of refused) assert.throws(() => checkSource(code), Error, code);

  // Words inside strings and comments are fine.
  assert.doesNotThrow(() => checkSource("async function t(r, ctx) { ctx.log('do not fetch(x) or require(y)'); // process.env\n return [] }"));

  // Shadowed even if the check were bypassed: these names are undefined inside.
  const fn = compileTransform('async function t(r, ctx) { return [typeof require, typeof module, typeof fetch, typeof this] }');
  const [res] = [await fn([], {})];
  assert.deepStrictEqual(res, ['undefined', 'undefined', 'undefined', 'object']);

  // A refused function is reported as a failed run, not thrown past execute().
  const out = await skill.execute({ transformFunction: "async function t(r, ctx) { return require('fs') }", helpers: {} });
  assert.strictEqual(out.success, false);
  assert.match(out.message, /require\(\) is not available/);
});

test('ctx.axios.create stays logged', async () => {
  const getDb = memoryDb();
  const code = `async function t(r, ctx) {
    const api = ctx.axios.create({ baseURL: '${base}' });
    const res = await api.get('/things', { params: { q: 'a' } });
    return res.data;
  }`;
  await withJsExecution({ getDb, source: 'dashboard', code },
    () => skill.runTransformFunction({ transformFunction: code, helpers: helpersWithCredentials() }));
  const [ex] = await getDb('executions').findAsync({});
  const reqs = ex.logs.filter((l) => l.detail && l.detail.kind === 'http');
  assert.strictEqual(reqs.length, 1);
  assert.strictEqual(reqs[0].detail.url, `${base}/things`);
  assert.match(reqs[0].detail.params, /"q":"a"/);
});

test('redactor: by saved value only, in every form it travels', () => {
  const { redactValue, redactUrl } = makeRedactor(new Set(['s3cr3t-value']), ['my saved key', 'abc']);
  const v = redactValue({ api_key: 'x-not-saved', anything: 'my saved key', q: 'has s3cr3t-value in it', [`k_s3cr3t-value`]: 1 });
  assert.deepStrictEqual(v, { api_key: 'x-not-saved', anything: '[redacted]', q: 'has [redacted] in it', 'k_[redacted]': 1 });
  assert.strictEqual(redactUrl('https://u:p@x.io/a/my%20saved%20key?token=t0&q=my+saved+key&page=2'),
    'https://x.io/a/[redacted]?token=t0&q=[redacted]&page=2');
  // Under four characters is not redacted, or every "abc" in a log would go.
  assert.strictEqual(redactValue('abc'), 'abc');
});
