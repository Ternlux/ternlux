/**
 * SQLite and DuckDB files inside a folder connection.
 *
 * Each table in a database file the folder holds is a table of the folder,
 * named `<file>__<table>`, and is read in place through every path a folder
 * table is read through: run_query, the Data Explorer connector, find_files /
 * search_files, and a workflow source node.
 *
 *   node --test testing/unit/folderDatabases.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const duck = require('../../public/duckdb');
const { ensureExtension } = require('../../public/duckdb/extensions');
const folders = require('../../public/imports/folderCatalog');
const localDuck = require('../../public/lib/duckdb');
const { findFiles, searchFiles } = require('../../public/chat/fileTools');
const duckConnector = require('../../plugins/connectors/duckdb');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-folder-db-'));
const at = (rel) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
};

fs.writeFileSync(at('customers.csv'), 'customer_id,name\n1,Acme\n2,Busan Marine\n');
// Not a SQLite database, whatever its name says: Windows leaves these behind.
fs.writeFileSync(at('photos/Thumbs.db'), 'not a database');
// A DuckDB file DuckDB cannot open: the right header, damaged contents.
const damaged = Buffer.alloc(3 * 4096);
damaged.write('DUCK', 8, 'latin1');
fs.writeFileSync(at('archive/damaged.duckdb'), damaged);

const conn = { id: 'f1', name: 'shop folder', dbType: 'duckdb', connectionType: 'file', fileType: 'folder', fileInfo: { filePath: root, isFolder: true } };

test.before(async () => {
  // A SQLite file, with a table whose name has a space in it.
  await ensureExtension('sqlite_scanner', { exec: duck.exec, query: duck.query });
  await duck.exec(`ATTACH ${duck.quoteLiteral(at('shop.sqlite'))} AS fixture_sqlite (TYPE sqlite)`);
  await duck.exec('CREATE TABLE fixture_sqlite.orders (order_id INTEGER, customer_id INTEGER, total DOUBLE)');
  await duck.exec('INSERT INTO fixture_sqlite.orders VALUES (10, 1, 99.5), (11, 2, 250), (12, 2, 40)');
  await duck.exec('CREATE TABLE fixture_sqlite."order items" (order_id INTEGER, sku VARCHAR)');
  await duck.exec("INSERT INTO fixture_sqlite.\"order items\" VALUES (10, 'HOOD-7'), (11, 'FAN-2')");
  await duck.exec('DETACH fixture_sqlite');
  // A DuckDB file one folder down.
  await duck.exec(`ATTACH ${duck.quoteLiteral(at('ops/warehouse.duckdb'))} AS fixture_duck`);
  await duck.exec("CREATE TABLE fixture_duck.stock AS SELECT * FROM (VALUES ('HOOD-7', 3), ('FAN-2', 0)) t(sku, qty)");
  await duck.exec('DETACH fixture_duck');
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the catalog lists every table inside SQLite and DuckDB files', async () => {
  const cat = await folders.catalog(root);
  const byName = Object.fromEntries(cat.tables.map((t) => [t.name, t]));
  assert.deepStrictEqual(Object.keys(byName).sort(), ['customers', 'ops_warehouse__stock', 'shop__order_items', 'shop__orders']);
  assert.strictEqual(byName.shop__order_items.sheet, 'order items');
  assert.strictEqual(byName.shop__orders.format, 'sqlite');
  assert.strictEqual(byName.ops_warehouse__stock.format, 'duckdb');
  assert.ok(!cat.tables.some((t) => /Thumbs/.test(t.rel)), 'a .db that is not SQLite is skipped');
  assert.deepStrictEqual(folders.summarize(cat).byFormat, { csv: 1, sqlite: 2, duckdb: 1 });
});

test('a database file that cannot be opened is reported, not dropped silently', async () => {
  const cat = await folders.catalog(root);
  assert.strictEqual(cat.unreadable.length, 1);
  assert.strictEqual(cat.unreadable[0].file, path.join('archive', 'damaged.duckdb'));
  assert.match(cat.unreadable[0].error, /Corrupt database file/);
  assert.deepStrictEqual(folders.summarize(cat).unreadable, cat.unreadable);
  const found = await findFiles([conn], {});
  assert.deepStrictEqual(found.sources[0].unreadable, cat.unreadable);
});

test('a database from a newer DuckDB says so', () => {
  const why = folders.whyUnreadable(new Error('IO Error: Trying to read a database file with version number 999, but we can only read versions between 64 and 68.'));
  assert.match(why, /^it was written by a newer version of DuckDB than Ternlux can read \(Trying to read/);
});

test('run_query joins a SQLite table, a DuckDB table and a CSV in one folder', async () => {
  const rows = await localDuck.runQuery({
    dbPath: root,
    query: `SELECT c.name, o.total, i.sku, s.qty
            FROM shop__orders o
            JOIN customers c USING (customer_id)
            JOIN shop__order_items i USING (order_id)
            JOIN ops_warehouse__stock s USING (sku)
            ORDER BY o.order_id`,
  });
  assert.deepStrictEqual(rows, [
    { name: 'Acme', total: 99.5, sku: 'HOOD-7', qty: 3 },
    { name: 'Busan Marine', total: 250, sku: 'FAN-2', qty: 0 },
  ]);
});

test('get_tables and get_columns see the database tables', async () => {
  const tables = await localDuck.getTables({ dbPath: root });
  assert.ok(tables.includes('shop__orders') && tables.includes('ops_warehouse__stock'));
  const cols = await localDuck.getColumns({ dbPath: root, table: 'shop__order_items' });
  assert.deepStrictEqual(cols.map((c) => c.name), ['order_id', 'sku']);
});

test('the Data Explorer connector lists and queries them', async () => {
  const config = { dbPath: root, connectionName: 'shop folder' };
  const res = await duckConnector.getTables(config, 'f1');
  assert.ok(res.success, res.message);
  assert.ok(res.tables.some((t) => t.name === 'shop__orders'));
  assert.ok(res.tables.some((t) => t.name === 'ops_warehouse__stock'));
});

test('find_files and search_files cover tables inside database files', async () => {
  const found = await findFiles([conn], { format: 'sqlite' });
  assert.deepStrictEqual(found.matches.map((m) => m.table).sort(), ['shop__order_items', 'shop__orders']);
  assert.ok(found.matches.some((m) => m.table_in_file === 'order items'));
  const hit = await searchFiles([conn], { text: 'fan-2' });
  assert.deepStrictEqual(hit.matches.map((m) => m.table).sort(), ['ops_warehouse__stock', 'shop__order_items']);
});

test('a workflow source reads a folder database table by name', async () => {
  const rows = [];
  for await (const chunk of duck.streamLocalRows(root, 'shop__orders')) rows.push(...chunk);
  assert.strictEqual(rows.length, 3);
  const cols = await duck.describeLocalSource(root, 'ops_warehouse__stock');
  assert.deepStrictEqual(cols.map((c) => c.name), ['sku', 'qty']);
  const DuckDB = require('../../public/transfomers/DuckDB');
  await DuckDB.registerSource(root, 'shop__orders', null, { connectionName: 'shop folder' });
  const { rows: big } = await duck.query('SELECT order_id FROM shop__orders WHERE total > 100');
  assert.deepStrictEqual(big, [{ order_id: 11 }]);
});

test('the Data Explorer still reads a folder database table after it was released', async () => {
  const config = { dbPath: root, connectionName: 'shop folder' };
  const sql = 'SELECT count(*)::INTEGER AS n FROM shop__orders';
  const first = await duckConnector.runQuery(config, 'f1', { query: sql });
  assert.ok(first.success, first.message);
  // Idle for longer than the release delay: the user's databases are detached.
  await new Promise((r) => setTimeout(r, 1500));
  const again = await duckConnector.runQuery(config, 'f1', { query: sql });
  assert.ok(again.success, again.message);
  assert.deepStrictEqual(again.rows, [{ n: 3 }]);
});

test('two database files with the same name in different folders are not confused', async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-folder-db2-'));
  try {
    const twin = path.join(other, 'shop.sqlite');
    await duck.exec(`ATTACH ${duck.quoteLiteral(twin)} AS fixture_twin (TYPE sqlite)`);
    await duck.exec('CREATE TABLE fixture_twin.invoices (id INTEGER)');
    await duck.exec('DETACH fixture_twin');
    await duck.holdDatabases(async () => {
      const mine = await duck.tablesAt(path.join(root, 'shop.sqlite'));
      const theirs = await duck.tablesAt(twin);
      assert.deepStrictEqual(mine, ['order items', 'orders']);
      assert.deepStrictEqual(theirs, ['invoices']);
    });
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('a cloud placeholder (no data on disk) is reported, never opened', async (t) => {
  if (process.platform !== 'darwin') { t.skip('macOS placeholders only'); return; }
  // A sparse file has a size and no blocks, as a "dataless" iCloud file does.
  const placeholder = at('cloud/huge.json');
  fs.writeFileSync(placeholder, '');
  fs.truncateSync(placeholder, 50 * 1024 * 1024);
  if (fs.statSync(placeholder).blocks !== 0) { fs.rmSync(placeholder); t.skip('filesystem does not make sparse files'); return; }
  try {
    const cat = await folders.catalog(root);
    assert.ok(!cat.tables.some((x) => x.rel === path.join('cloud', 'huge.json')), 'placeholder must not become a table');
    const entry = cat.unreadable.find((u) => u.file === path.join('cloud', 'huge.json'));
    assert.ok(entry, 'placeholder is listed as unreadable');
    assert.match(entry.error, /not downloaded/);
  } finally {
    fs.rmSync(path.dirname(placeholder), { recursive: true, force: true });
  }
});
