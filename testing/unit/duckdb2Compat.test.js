/**
 * DuckDB 2.x, set up to behave as 1.x did where saved work depends on it.
 *
 * The instance is created with compatibility settings (public/duckdb
 * INSTANCE_SETTINGS). These tests pin each one down, so a later upgrade that
 * drops a setting, or a DuckDB that renames one, fails here instead of in a
 * user's workflow.
 *
 *   node --test testing/unit/duckdb2Compat.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const duck = require('../../public/duckdb');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-duck2-'));

/** The storage version number in a .duckdb file's header (64..68 is 1.x; 2.0 writes more). */
function storageVersion(file) {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, 20, 0); } finally { fs.closeSync(fd); }
  assert.strictEqual(header.toString('latin1', 8, 12), 'DUCK', `${file} is not a DuckDB file`);
  return Number(header.readBigUInt64LE(12));
}

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the engine is DuckDB 2.x', async () => {
  const { rows } = await duck.query('SELECT version() AS v');
  assert.match(rows[0].v, /^v2\./);
});

test('every compatibility setting is in force', async () => {
  const { rows } = await duck.query(`SELECT
    current_setting('storage_compatibility_version') AS storage,
    current_setting('lambda_syntax') AS lambda,
    current_setting('legacy_disable_null_type') AS no_null_type,
    current_setting('error_on_division_by_zero') AS div_error,
    current_setting('regex_match_operator_semantics') AS regex`);
  assert.deepStrictEqual({ ...rows[0] }, {
    storage: 'v1.5.0',
    lambda: 'enable_single_arrow',
    no_null_type: true,
    div_error: false,
    regex: 'full',
  });
});

test('a database file the app creates is written in the 1.5 format', async () => {
  const file = path.join(root, 'output.duckdb');
  const alias = await duck.attachDb(file);
  await duck.exec(`CREATE TABLE ${duck.quoteIdentifier(alias)}.t AS SELECT 1 AS i`);
  await duck.detachDb(file);
  // 64..68 are the 1.x storage versions; DuckDB 1.5 reads all of them. A file
  // in 2.0's own format is past 68 and no 1.x can open it.
  const version = storageVersion(file);
  assert.ok(version >= 64 && version <= 68, `storage version ${version} is not one DuckDB 1.x reads`);
});

test('an existing 1.x file stays in its format after the app writes to it', async () => {
  const file = path.join(root, 'old.duckdb');
  await duck.exec(`ATTACH ${duck.quoteLiteral(file)} AS make_old (STORAGE_VERSION 'v1.0.0')`);
  await duck.exec('CREATE TABLE make_old.t AS SELECT 1 AS i');
  await duck.exec('DETACH make_old');
  const before = storageVersion(file);

  const alias = await duck.attachDb(file);
  await duck.exec(`INSERT INTO ${duck.quoteIdentifier(alias)}.t VALUES (2)`);
  const { rows } = await duck.query(`SELECT count(*)::INTEGER AS n FROM ${duck.quoteIdentifier(alias)}.t`);
  await duck.detachDb(file);
  assert.strictEqual(rows[0].n, 2);
  assert.strictEqual(storageVersion(file), before);
});

test('a file in the DuckDB 2.0 format, made elsewhere, is read', async () => {
  const file = path.join(root, 'from-duckdb-2.duckdb');
  await duck.exec(`ATTACH ${duck.quoteLiteral(file)} AS make_new (STORAGE_VERSION 'v2.0.0')`);
  await duck.exec('CREATE TABLE make_new.sales AS SELECT range AS id FROM range(1000)');
  await duck.exec('DETACH make_new');
  assert.ok(storageVersion(file) > 68, 'fixture should be in the 2.0 format');

  const alias = await duck.attachDb(file);
  const { rows } = await duck.query(`SELECT count(*)::INTEGER AS n FROM ${duck.quoteIdentifier(alias)}.sales`);
  await duck.detachDb(file);
  assert.strictEqual(rows[0].n, 1000);
});

test('both lambda spellings work: saved SQL with x -> and new SQL with lambda x:', async () => {
  const { rows } = await duck.query(`SELECT
    list_transform([1, 2, 3], x -> x * 10) AS arrow,
    list_transform([1, 2, 3], lambda x: x * 10) AS keyword,
    map_from_entries(list_transform(map_entries(MAP {'a': 1}), e -> {'key': e.key, 'value': e.value + 1})) AS m`);
  assert.deepStrictEqual(rows[0].arrow, [10, 20, 30]);
  assert.deepStrictEqual(rows[0].keyword, [10, 20, 30]);
  assert.ok(rows[0].m, 'map rebuilt through an arrow lambda');
});

test('the arrow lambda also works on a streaming read (its own connection)', async () => {
  const out = [];
  for await (const chunk of duck.streamRows('SELECT unnest(list_transform([1, 2], x -> x + 1)) AS v')) out.push(...chunk);
  assert.deepStrictEqual(out.map((r) => r.v), [2, 3]);
});

test('an untyped NULL column can take values later, as in 1.x', async () => {
  await duck.exec('CREATE OR REPLACE TABLE null_col AS SELECT NULL AS x WHERE false');
  await duck.exec('INSERT INTO null_col VALUES (42)');
  const { rows } = await duck.query('SELECT typeof(x) AS t, x FROM null_col');
  assert.strictEqual(rows[0].t, 'INTEGER');
  assert.strictEqual(Number(rows[0].x), 42);
  await duck.exec('DROP TABLE null_col');
});

test('integer division and modulo by zero give NULL, not an error', async () => {
  const { rows } = await duck.query('SELECT 7 // 0 AS d, 7 % 0 AS m, 7 / 0 AS f');
  assert.strictEqual(rows[0].d, null);
  assert.strictEqual(rows[0].m, null);
  // `/` is floating-point division and gives Infinity, in 1.5 and 2.0 alike.
  assert.strictEqual(String(rows[0].f), 'Infinity');
});

test('~ matches the whole string, as in 1.x', async () => {
  const { rows } = await duck.query("SELECT 'abc' ~ 'b' AS part, 'abc' ~ 'a.c' AS whole, regexp_matches('abc', 'b') AS fn");
  assert.strictEqual(rows[0].part, false);
  assert.strictEqual(rows[0].whole, true);
  assert.strictEqual(rows[0].fn, true); // the function was always a partial match
});
