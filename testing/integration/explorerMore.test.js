/**
 * The Data Explorer's "load more": a run that stops at the cap leaves its
 * query open, and explorer:more reads the next batches from the same cursor.
 *
 * Driven through the real explorer IPC handlers (public/database) and the
 * real connectors, against real servers. Each engine gets a table of N rows
 * with ids 1..N; the test reads the first batch through explorer:run and the
 * rest through explorer:more, and checks every id arrives exactly once, in
 * order, with the statement run once.
 *
 *   TERNLUX_PG_TEST="postgres://user:pass@127.0.0.1:5432/db"
 *   TERNLUX_MYSQL_TEST="mysql://user:pass@127.0.0.1:3306/db"
 *   TERNLUX_MSSQL_TEST="mssql://sa:pass@127.0.0.1:1433/master"
 *   TERNLUX_MONGO_TEST="mongodb://user:pass@127.0.0.1:27017/?authSource=admin"
 *     node --test testing/integration/explorerMore.test.js
 *
 * Each engine is skipped unless its variable is set; DuckDB always runs. Use
 * throwaway databases: the test creates and drops its own tables.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { registerDatabaseIpc } = require('../../public/database');
const openResults = require('../../public/database/openResults');

const N = 12345;
const CAP = 5000;
const TABLE = 'ternlux_more_test';

const connectors = {
  postgres: require('../../plugins/connectors/postgres'),
  mysql: require('../../plugins/connectors/mysql'),
  mssql: require('../../plugins/connectors/mssql'),
  mongodb: require('../../plugins/connectors/mongodb'),
  duckdb: require('../../plugins/connectors/duckdb'),
};

const fromUrl = (env, extra = {}) => {
  const v = process.env[env];
  if (!v) return null;
  const u = new URL(v);
  return {
    host: u.hostname,
    port: Number(u.port),
    database: u.pathname.slice(1),
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    ssl: false,
    ...extra,
  };
};

// The explorer's handlers, registered on a stand-in for ipcMain.
function explorer(configs) {
  const handlers = {};
  registerDatabaseIpc({
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    pluginManager: {
      hasConnector: (t) => Boolean(connectors[t]),
      getConnector: (t) => connectors[t],
    },
    getFullConfig: async (id) => configs[id],
    getUserDataDir: () => os.tmpdir(),
    listConnections: async () => [],
  });
  return {
    run: (dbType, connectionId, statement) => handlers['explorer:run']({}, { dbType, connectionId, statement }),
    more: (resultId, limit) => handlers['explorer:more']({}, { resultId, limit }),
    close: (resultId) => handlers['explorer:close-result']({}, { resultId }),
  };
}

/** Read a result to its end through explorer:more; every row, in order. */
async function readAll(ex, first, limit = CAP) {
  const rows = [...first.rows];
  let id = first.resultId;
  let batches = 1;
  while (id) {
    // eslint-disable-next-line no-await-in-loop
    const next = await ex.more(id, limit);
    assert.strictEqual(next.success, true, next.message);
    rows.push(...next.rows);
    batches += 1;
    id = next.hasMore ? id : null;
  }
  return { rows, batches };
}

const ids = (rows, key = 'id') => rows.map((r) => Number(r[key]));
const expectSequence = (got, n = N) => {
  assert.strictEqual(got.length, n, `expected ${n} rows, got ${got.length}`);
  for (let i = 0; i < n; i += 1) {
    if (got[i] !== i + 1) assert.fail(`row ${i} is id ${got[i]}, expected ${i + 1}`);
  }
};

/**
 * The same checks for every SQL engine. `sql` holds that dialect's setup and
 * the statements read back.
 */
async function sqlEngineChecks(t, { dbType, id, config, sql }) {
  const ex = explorer({ [id]: config });
  const conn = connectors[dbType];
  const exec = async (query) => {
    const r = await conn.runQuery(config, id, { query });
    assert.notStrictEqual(r.success, false, r.message);
    return r;
  };
  try {
    for (const stmt of sql.setup) await exec(stmt); // eslint-disable-line no-await-in-loop

    await t.test('first batch is capped and says more can be read', async () => {
      const first = await ex.run(dbType, id, sql.all);
      assert.strictEqual(first.success, true, first.message);
      assert.strictEqual(first.rows.length, CAP);
      assert.strictEqual(first.truncated, true);
      assert.ok(first.resultId, 'an open result id');
      await ex.close(first.resultId);
    });

    await t.test('every row arrives once, in order, across batches', async () => {
      const first = await ex.run(dbType, id, sql.all);
      const { rows, batches } = await readAll(ex, first);
      expectSequence(ids(rows));
      assert.strictEqual(batches, Math.ceil(N / CAP));
      assert.strictEqual(openResults.openCount(), 0, 'an exhausted result closes itself');
    });

    await t.test('small batches still read everything (uneven sizes)', async () => {
      const first = await ex.run(dbType, id, sql.all);
      const { rows } = await readAll(ex, first, 1777);
      expectSequence(ids(rows));
    });

    await t.test('a result that fits is not kept open', async () => {
      const r = await ex.run(dbType, id, sql.few);
      assert.strictEqual(r.success, true, r.message);
      assert.strictEqual(r.truncated, false);
      assert.strictEqual(r.resultId, null);
      assert.strictEqual(openResults.openCount(), 0);
    });

    await t.test('exactly the cap is not truncated', async () => {
      const r = await ex.run(dbType, id, sql.exactlyCap);
      assert.strictEqual(r.rows.length, CAP);
      assert.strictEqual(r.truncated, false);
      assert.strictEqual(r.resultId, null);
    });

    await t.test('the cap plus one leaves one row for the next batch', async () => {
      const r = await ex.run(dbType, id, sql.capPlusOne);
      assert.strictEqual(r.truncated, true);
      const next = await ex.more(r.resultId, CAP);
      assert.strictEqual(next.success, true, next.message);
      assert.deepStrictEqual(ids(next.rows), [CAP + 1]);
      assert.strictEqual(next.hasMore, false);
    });

    await t.test('closing early releases the connection; the engine keeps answering', async () => {
      const opened = [];
      // More open results than a small pool has connections would hang if a
      // close did not give its connection back.
      for (let i = 0; i < 12; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const r = await ex.run(dbType, id, sql.all);
        assert.strictEqual(r.success, true, r.message);
        opened.push(r.resultId);
        // eslint-disable-next-line no-await-in-loop
        await ex.close(r.resultId);
      }
      await new Promise((r) => setTimeout(r, 300));
      const after = await ex.run(dbType, id, sql.few);
      assert.strictEqual(after.success, true, after.message);
      assert.strictEqual(openResults.openCount(), 0);
      const gone = await ex.more(opened[0], CAP);
      assert.strictEqual(gone.success, false);
      assert.strictEqual(gone.expired, true);
    });

    await t.test('two open results read independently', async () => {
      const a = await ex.run(dbType, id, sql.all);
      const b = await ex.run(dbType, id, sql.all);
      const a2 = await ex.more(a.resultId, CAP);
      const b2 = await ex.more(b.resultId, CAP);
      assert.strictEqual(Number(a2.rows[0].id), CAP + 1);
      assert.strictEqual(Number(b2.rows[0].id), CAP + 1);
      const restA = await readAll(ex, { rows: [], resultId: a.resultId });
      assert.strictEqual(restA.rows.length, N - 2 * CAP);
      await ex.close(b.resultId);
    });

    await t.test('same-named columns stay apart in later batches', async () => {
      const r = await ex.run(dbType, id, sql.duplicateNames);
      assert.strictEqual(r.success, true, r.message);
      const names = r.columns.map((c) => c.name);
      assert.strictEqual(names.length, 2, `columns: ${names.join(', ')}`);
      const next = await ex.more(r.resultId, 10);
      assert.strictEqual(next.success, true, next.message);
      assert.deepStrictEqual(Object.keys(next.rows[0]), names);
      assert.strictEqual(Number(next.rows[0][names[0]]), CAP + 1);
      await ex.close(r.resultId);
    });

    await t.test('the statement runs once: a write is not repeated', async () => {
      await exec(sql.countSetup);
      const r = await ex.run(dbType, id, sql.insertOne);
      assert.strictEqual(r.success, true, r.message);
      assert.strictEqual(r.resultId, null);
      const c = await ex.run(dbType, id, sql.countRows);
      assert.strictEqual(Number(Object.values(c.rows[0])[0]), 1);
    });
  } finally {
    openResults.closeAll();
    for (const stmt of sql.teardown) await exec(stmt).catch(() => {}); // eslint-disable-line no-await-in-loop
    if (conn.closeConnection) await conn.closeConnection(id).catch(() => {});
  }
}

test('Postgres', { skip: !process.env.TERNLUX_PG_TEST && 'set TERNLUX_PG_TEST' }, async (t) => {
  await sqlEngineChecks(t, {
    dbType: 'postgres',
    id: 'more-pg',
    config: fromUrl('TERNLUX_PG_TEST'),
    sql: {
      setup: [
        `DROP TABLE IF EXISTS ${TABLE}`, `DROP TABLE IF EXISTS ${TABLE}_w`,
        `CREATE TABLE ${TABLE} AS SELECT g AS id, md5(g::text) AS label FROM generate_series(1, ${N}) g`,
      ],
      all: `SELECT id, label FROM ${TABLE} ORDER BY id`,
      few: `SELECT id FROM ${TABLE} WHERE id <= 10 ORDER BY id`,
      exactlyCap: `SELECT id FROM ${TABLE} WHERE id <= ${CAP} ORDER BY id`,
      capPlusOne: `SELECT id FROM ${TABLE} WHERE id <= ${CAP + 1} ORDER BY id`,
      duplicateNames: `SELECT id AS x, id * 10 AS x FROM ${TABLE} ORDER BY id`,
      countSetup: `CREATE TABLE ${TABLE}_w (n INT)`,
      insertOne: `INSERT INTO ${TABLE}_w VALUES (1)`,
      countRows: `SELECT COUNT(*) AS n FROM ${TABLE}_w`,
      teardown: [`DROP TABLE IF EXISTS ${TABLE}`, `DROP TABLE IF EXISTS ${TABLE}_w`],
    },
  });
});

test('MySQL', { skip: !process.env.TERNLUX_MYSQL_TEST && 'set TERNLUX_MYSQL_TEST' }, async (t) => {
  await sqlEngineChecks(t, {
    dbType: 'mysql',
    id: 'more-mysql',
    config: fromUrl('TERNLUX_MYSQL_TEST'),
    sql: {
      setup: [
        `DROP TABLE IF EXISTS ${TABLE}`, `DROP TABLE IF EXISTS ${TABLE}_w`,
        `CREATE TABLE ${TABLE} (id INT PRIMARY KEY, label VARCHAR(40))`,
        'SET SESSION cte_max_recursion_depth = 100000',
        `INSERT INTO ${TABLE} WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < ${N}) SELECT n, CONCAT('row ', n) FROM s`,
      ],
      all: `SELECT id, label FROM ${TABLE} ORDER BY id`,
      few: `SELECT id FROM ${TABLE} WHERE id <= 10 ORDER BY id`,
      exactlyCap: `SELECT id FROM ${TABLE} WHERE id <= ${CAP} ORDER BY id`,
      capPlusOne: `SELECT id FROM ${TABLE} WHERE id <= ${CAP + 1} ORDER BY id`,
      duplicateNames: `SELECT id AS x, id * 10 AS x FROM ${TABLE} ORDER BY id`,
      countSetup: `CREATE TABLE ${TABLE}_w (n INT)`,
      insertOne: `INSERT INTO ${TABLE}_w VALUES (1)`,
      countRows: `SELECT COUNT(*) AS n FROM ${TABLE}_w`,
      teardown: [`DROP TABLE IF EXISTS ${TABLE}`, `DROP TABLE IF EXISTS ${TABLE}_w`],
    },
  });
});

test('SQL Server', { skip: !process.env.TERNLUX_MSSQL_TEST && 'set TERNLUX_MSSQL_TEST' }, async (t) => {
  await sqlEngineChecks(t, {
    dbType: 'mssql',
    id: 'more-mssql',
    config: fromUrl('TERNLUX_MSSQL_TEST', { trustServerCertificate: true }),
    sql: {
      setup: [
        `IF OBJECT_ID('${TABLE}') IS NOT NULL DROP TABLE ${TABLE}`,
        `IF OBJECT_ID('${TABLE}_w') IS NOT NULL DROP TABLE ${TABLE}_w`,
        `SELECT TOP (${N}) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS INT) AS id, `
          + `CONVERT(VARCHAR(40), NEWID()) AS label INTO ${TABLE} FROM sys.all_objects a CROSS JOIN sys.all_objects b`,
      ],
      all: `SELECT id, label FROM ${TABLE} ORDER BY id`,
      few: `SELECT id FROM ${TABLE} WHERE id <= 10 ORDER BY id`,
      exactlyCap: `SELECT id FROM ${TABLE} WHERE id <= ${CAP} ORDER BY id`,
      capPlusOne: `SELECT id FROM ${TABLE} WHERE id <= ${CAP + 1} ORDER BY id`,
      duplicateNames: `SELECT id AS x, id * 10 AS x FROM ${TABLE} ORDER BY id`,
      countSetup: `CREATE TABLE ${TABLE}_w (n INT)`,
      insertOne: `INSERT INTO ${TABLE}_w VALUES (1)`,
      countRows: `SELECT COUNT(*) AS n FROM ${TABLE}_w`,
      teardown: [
        `IF OBJECT_ID('${TABLE}') IS NOT NULL DROP TABLE ${TABLE}`,
        `IF OBJECT_ID('${TABLE}_w') IS NOT NULL DROP TABLE ${TABLE}_w`,
      ],
    },
  });
});

test('DuckDB', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-more-'));
  const csv = path.join(dir, 'numbers.csv');
  fs.writeFileSync(csv, `id,label\n${Array.from({ length: N }, (_, i) => `${i + 1},row ${i + 1}`).join('\n')}\n`);
  const id = 'more-duck';
  const config = { dbPath: csv };
  const ex = explorer({ [id]: config });
  const tables = await connectors.duckdb.getTables(config, id);
  const table = (tables.tables || tables.rows || tables || [])[0];
  const name = typeof table === 'string' ? table : (table.name || table.table_name);
  try {
    await t.test('every row arrives once, in order, across batches', async () => {
      const first = await ex.run('duckdb', id, `SELECT id, label FROM "${name}" ORDER BY id`);
      assert.strictEqual(first.success, true, first.message);
      assert.strictEqual(first.rows.length, CAP);
      assert.ok(first.resultId);
      const { rows } = await readAll(ex, first, 3001);
      expectSequence(ids(rows));
      assert.strictEqual(openResults.openCount(), 0);
    });

    await t.test('a generated range larger than a DuckDB chunk', async () => {
      const first = await ex.run('duckdb', id, 'SELECT range + 1 AS id FROM range(100000)');
      const { rows } = await readAll(ex, first);
      expectSequence(ids(rows), 100000);
    });

    await t.test('the shared connection keeps working while a result is open', async () => {
      const open = await ex.run('duckdb', id, `SELECT id FROM "${name}" ORDER BY id`);
      const other = await ex.run('duckdb', id, 'SELECT 42 AS answer');
      assert.strictEqual(other.rows[0].answer, 42);
      const next = await ex.more(open.resultId, 10);
      assert.strictEqual(Number(next.rows[0].id), CAP + 1);
      await ex.close(open.resultId);
    });

    await t.test('a result that fits is not kept open', async () => {
      const r = await ex.run('duckdb', id, 'SELECT 1 AS id');
      assert.strictEqual(r.resultId, null);
    });
  } finally {
    openResults.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MongoDB', { skip: !process.env.TERNLUX_MONGO_TEST && 'set TERNLUX_MONGO_TEST' }, async (t) => {
  const id = 'more-mongo';
  // The connector takes its database from the URI's path.
  const u = new URL(process.env.TERNLUX_MONGO_TEST);
  u.pathname = '/ternlux_more_test';
  const config = { uri: u.toString(), database: 'ternlux_more_test' };
  const ex = explorer({ [id]: config });
  const { MongoClient } = require('../../plugins/connectors/mongodb/node_modules/mongodb');
  const client = await MongoClient.connect(config.uri);
  const coll = client.db(config.database).collection('items');
  await coll.deleteMany({});
  await coll.insertMany(Array.from({ length: N }, (_, i) => ({ id: i + 1, tag: i % 3 === 0 ? 'a' : 'b' })));
  try {
    await t.test('find: every document once, in order', async () => {
      const first = await ex.run('mongodb', id, 'db.items.find({}).sort({ id: 1 })');
      assert.strictEqual(first.success, true, first.message);
      assert.strictEqual(first.rows.length, CAP);
      assert.ok(first.resultId);
      const { rows } = await readAll(ex, first);
      expectSequence(ids(rows));
    });

    await t.test('find with a filter', async () => {
      const first = await ex.run('mongodb', id, 'db.items.find({ tag: "b" }).sort({ id: 1 })');
      const { rows } = await readAll(ex, first);
      assert.strictEqual(rows.length, N - Math.ceil(N / 3));
      assert.ok(rows.every((r) => r.tag === 'b'));
    });

    await t.test('the user\'s own .limit() is still the end', async () => {
      const first = await ex.run('mongodb', id, 'db.items.find({}).sort({ id: 1 }).limit(7000)');
      const { rows } = await readAll(ex, first);
      expectSequence(ids(rows), 7000);
    });

    await t.test('aggregate: every document once, in order', async () => {
      const first = await ex.run('mongodb', id, 'db.items.aggregate([{ $sort: { id: 1 } }, { $project: { _id: 0, id: 1 } }])');
      assert.strictEqual(first.success, true, first.message);
      const { rows } = await readAll(ex, first, 4096);
      expectSequence(ids(rows));
    });

    await t.test('distinct pages through its values', async () => {
      const first = await ex.run('mongodb', id, 'db.items.distinct("id")');
      assert.strictEqual(first.success, true, first.message);
      const { rows } = await readAll(ex, first);
      assert.strictEqual(rows.length, N);
    });

    await t.test('closing an open cursor early', async () => {
      const r = await ex.run('mongodb', id, 'db.items.find({}).sort({ id: 1 })');
      await ex.close(r.resultId);
      const gone = await ex.more(r.resultId, 10);
      assert.strictEqual(gone.expired, true);
      const after = await ex.run('mongodb', id, 'db.items.find({ id: 1 })');
      assert.strictEqual(after.rows.length, 1);
    });
  } finally {
    openResults.closeAll();
    await client.db(config.database).dropDatabase().catch(() => {});
    await client.close();
    if (connectors.mongodb.closeConnection) await connectors.mongodb.closeConnection(id).catch(() => {});
  }
});
