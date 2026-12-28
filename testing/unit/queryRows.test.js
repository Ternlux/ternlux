/**
 * How many rows run_query returns, what the model reads of them, and the
 * Data Explorer's open results.
 *
 *   run_query: `limit` defaults to 50 with no ceiling; the result says how
 *   many rows matched and whether some were left out; a table in the final
 *   answer shows every row a run_query returned.
 *
 *   openResults / rowPump: the store and the stream adapter behind "load
 *   more", without a database.
 */

const test = require('node:test');
const assert = require('node:assert');

const chat = require('../../public/chat/chatAssistant');
const { MAIN_SCHEMAS, WORKFLOW_SCHEMAS } = require('../../public/chat/toolSchemas');
const openResults = require('../../public/database/openResults');
const { createRowPump } = require('../../public/database/rowPump');

const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `row ${i + 1}` }));

function helpersWith(rows) {
  const calls = [];
  return {
    calls,
    connections: [{ id: 'pg', name: 'pg', dbType: 'postgres' }],
    getConnection: () => ({ id: 'pg', dbType: 'postgres' }),
    runQuery: async (connection, query) => { calls.push(query); return rows; },
  };
}
const query = (helpers, args) => chat.runReadOnlyQuery(helpers, { connection: 'pg', query: 'SELECT * FROM t', ...args });

// ── run_query ──────────────────────────────────────────────────────────────

test('run_query returns 50 rows by default and says the rest were left out', async () => {
  const r = await query(helpersWith(rowsOf(120)), {});
  assert.strictEqual(r.rows.length, 50);
  assert.strictEqual(r.rowCount, 120);
  assert.strictEqual(r.returned, 50);
  assert.strictEqual(r.truncated, true);
});

test('run_query has no ceiling: a limit above 50 is honoured', async () => {
  const r = await query(helpersWith(rowsOf(12000)), { limit: 10000 });
  assert.strictEqual(r.rows.length, 10000);
  assert.strictEqual(r.truncated, true);
  const all = await query(helpersWith(rowsOf(300)), { limit: 1000 });
  assert.strictEqual(all.rows.length, 300);
  assert.strictEqual(all.truncated, false);
});

test('run_query: a nonsense limit falls back to the default', async () => {
  for (const limit of [0, -5, 'lots', null]) {
    // eslint-disable-next-line no-await-in-loop
    const r = await query(helpersWith(rowsOf(80)), { limit });
    assert.strictEqual(r.rows.length, 50, `limit ${limit}`);
  }
  const frac = await query(helpersWith(rowsOf(80)), { limit: 7.9 });
  assert.strictEqual(frac.rows.length, 7);
});

test('run_query still refuses writes', async () => {
  await assert.rejects(query(helpersWith([]), { query: 'DELETE FROM t' }), /read-only/i);
});

test('the tool description says rows stay in context until the final answer', () => {
  for (const schemas of [MAIN_SCHEMAS, WORKFLOW_SCHEMAS]) {
    const t = schemas.find((x) => x.name === 'run_query');
    assert.strictEqual(t.input_schema.properties.final, undefined);
    assert.match(t.input_schema.properties.limit.description, /no maximum/);
    assert.match(t.description, /final answer ends the loop/);
  }
});

// ── what the model reads ───────────────────────────────────────────────────

test('a result too big for the context keeps whole rows and says how many', () => {
  const rows = rowsOf(5000);
  const text = chat._serializeObservation({
    tool: 'run_query', args: {}, result: { rowCount: 5000, returned: 5000, truncated: false, rows },
  });
  const seen = JSON.parse(text); // still valid JSON: no cut mid-row
  assert.ok(seen.rowsShown > 0 && seen.rowsShown < 5000);
  assert.strictEqual(seen.rows.length, seen.rowsShown);
  assert.deepStrictEqual(seen.rows[seen.rowsShown - 1], rows[seen.rowsShown - 1]);
  assert.match(seen.note, /aggregate in SQL/);
  assert.ok(text.length <= 50000);
});

test('a small result reaches the model whole', () => {
  const result = { rowCount: 3, returned: 3, truncated: false, rows: rowsOf(3) };
  assert.deepStrictEqual(JSON.parse(chat._serializeObservation({ tool: 'run_query', args: {}, result })), result);
});

// ── the answer table ───────────────────────────────────────────────────────

const pad = (result) => [{ index: 1, actions: [{ tool: 'run_query', args: {}, result }] }];

test('a table sourced from run_query shows every row it returned', () => {
  const [v] = chat._resolveVisuals([{ type: 'table', source: '1.1' }],
    pad({ rowCount: 3000, returned: 3000, rows: rowsOf(3000) }));
  assert.strictEqual(v.data.length, 3000);
  assert.strictEqual(v.totalRows, undefined);
});

test('a run_query table stops at its ceiling and says how many there were', () => {
  const n = chat._MAX_QUERY_TABLE_ROWS + 500;
  const [v] = chat._resolveVisuals([{ type: 'table', source: '1.1' }],
    pad({ rowCount: n, returned: n, rows: rowsOf(n) }));
  assert.strictEqual(v.data.length, chat._MAX_QUERY_TABLE_ROWS);
  assert.strictEqual(v.totalRows, n);
});

test('a chart, and a table from another tool, keep the 500-point limit', () => {
  const rows = rowsOf(900);
  const scratch = [{ index: 1, actions: [
    { tool: 'run_query', args: {}, result: { rowCount: 900, returned: 900, rows } },
    { tool: 'run_javascript', args: {}, result: { ran: true, rows } },
  ] }];
  const [bar, jsTable] = chat._resolveVisuals([
    { type: 'bar', source: '1.1', x: 'name', y: 'id' },
    { type: 'table', source: '1.2' },
  ], scratch);
  assert.strictEqual(bar.data.length, 500);
  assert.strictEqual(jsTable.data.length, 500);
});

// ── open results ───────────────────────────────────────────────────────────

function fakeCursor(total, { pageCap = Infinity } = {}) {
  let at = 0;
  const state = { closed: 0, reads: 0 };
  return {
    state,
    more: {
      pending: [],
      read: async (n) => {
        state.reads += 1;
        const take = Math.min(n, pageCap, total - at);
        const out = Array.from({ length: Math.max(0, take) }, (_, i) => ({ id: at + i + 1 }));
        at += out.length;
        return out;
      },
      close: () => { state.closed += 1; },
    },
  };
}

test('readMore reads batches in order and closes the result at the end', async () => {
  const c = fakeCursor(12);
  const id = openResults.keepOpen(c.more);
  const a = await openResults.readMore(id, 5);
  const b = await openResults.readMore(id, 5);
  const d = await openResults.readMore(id, 5);
  assert.deepStrictEqual([a, b, d].map((r) => r.rows.map((x) => x.id)), [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [11, 12]]);
  assert.deepStrictEqual([a.hasMore, b.hasMore, d.hasMore], [true, true, false]);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(c.state.closed, 1);
  assert.strictEqual((await openResults.readMore(id, 5)).expired, true);
});

test('short pages (BigQuery caps a page by bytes) are topped up to the batch', async () => {
  const c = fakeCursor(50, { pageCap: 7 });
  const id = openResults.keepOpen(c.more);
  const a = await openResults.readMore(id, 20);
  assert.strictEqual(a.rows.length, 20);
  assert.strictEqual(a.hasMore, true);
  openResults.closeResult(id);
});

test('the probe row from the first batch comes first', async () => {
  const c = fakeCursor(3);
  const id = openResults.keepOpen({ ...c.more, pending: [{ id: 0 }] });
  const a = await openResults.readMore(id, 10);
  assert.deepStrictEqual(a.rows.map((r) => r.id), [0, 1, 2, 3]);
  assert.strictEqual(a.hasMore, false);
});

test('reads of one result never interleave', async () => {
  const c = fakeCursor(30);
  const id = openResults.keepOpen(c.more);
  const [a, b, d] = await Promise.all([1, 2, 3].map(() => openResults.readMore(id, 10)));
  assert.deepStrictEqual([a, b, d].map((r) => r.rows[0].id), [1, 11, 21]);
});

test('convert is applied to every batch', async () => {
  const c = fakeCursor(4);
  const id = openResults.keepOpen(c.more, { convert: (rows) => rows.map((r) => ({ n: r.id * 10 })) });
  const a = await openResults.readMore(id, 10);
  assert.deepStrictEqual(a.rows, [{ n: 10 }, { n: 20 }, { n: 30 }, { n: 40 }]);
});

test('a read that fails closes the result and says to run again', async () => {
  let closed = 0;
  const id = openResults.keepOpen({
    pending: [], read: async () => { throw new Error('cursor "c1" does not exist'); }, close: () => { closed += 1; },
  });
  const r = await openResults.readMore(id, 10);
  assert.strictEqual(r.success, false);
  assert.match(r.message, /does not exist.*Run the query again/);
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(closed, 1);
});

test('the oldest open result closes once too many are open', async () => {
  const cursors = Array.from({ length: openResults.MAX_OPEN + 1 }, () => fakeCursor(100));
  const ids = [];
  for (const c of cursors) {
    ids.push(openResults.keepOpen(c.more));
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 2));
  }
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(cursors[0].state.closed, 1);
  assert.strictEqual(openResults.openCount(), openResults.MAX_OPEN);
  assert.strictEqual((await openResults.readMore(ids[0], 1)).expired, true);
  openResults.closeAll();
  await new Promise((r) => setImmediate(r));
  assert.ok(cursors.every((c) => c.state.closed === 1));
});

test('an idle result closes itself', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = fakeCursor(100);
  const id = openResults.keepOpen(c.more);
  t.mock.timers.tick(openResults.IDLE_MS + 1);
  t.mock.timers.reset();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(c.state.closed, 1);
  assert.strictEqual((await openResults.readMore(id, 1)).expired, true);
});

test('arrayMore pages a result that is already in memory', async () => {
  const id = openResults.keepOpen(openResults.arrayMore(rowsOf(7)));
  const a = await openResults.readMore(id, 4);
  const b = await openResults.readMore(id, 4);
  assert.deepStrictEqual([a.rows.length, a.hasMore, b.rows.length, b.hasMore], [4, true, 3, false]);
});

// ── row pump ───────────────────────────────────────────────────────────────

test('the row pump pauses at a full batch, keeps rows in flight, resumes on read', async () => {
  const { EventEmitter } = require('events');
  const src = new EventEmitter();
  let paused = false;
  let next = 1;
  const total = 25;
  const pump = createRowPump({ pause: () => { paused = true; }, resume: () => { paused = false; flow(); } });
  function flow() {
    // A driver keeps delivering a few rows after pause() — they must be kept.
    setImmediate(() => {
      let inFlight = 3;
      while (next <= total && (!paused || inFlight-- > 0)) pump.push({ id: next++ });
      if (next > total) pump.end();
    });
  }
  flow();
  const a = await pump.read(10);
  const b = await pump.read(10);
  const c = await pump.read(10);
  const d = await pump.read(10);
  const got = [...a, ...b, ...c].map((r) => r.id);
  assert.deepStrictEqual(got, Array.from({ length: total }, (_, i) => i + 1));
  assert.deepStrictEqual([a.length, b.length, d.length], [10, 10, 0]);
  src.removeAllListeners();
});

test('the row pump reports an error after the rows that came before it', async () => {
  const pump = createRowPump({ pause() {}, resume() {} });
  pump.push({ id: 1 });
  pump.fail(new Error('connection reset'));
  assert.deepStrictEqual(await pump.read(5), [{ id: 1 }]);
  await assert.rejects(pump.read(5), /connection reset/);
});
