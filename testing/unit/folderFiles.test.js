/**
 * Folder connections, find_files and search_files, against a real folder tree.
 *
 * A folder connection makes every readable file under a folder — at any depth,
 * including files saved later — a table, and the assistant finds files and the
 * rows inside them without opening connections one by one.
 *
 *   node --test testing/unit/folderFiles.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');

const folders = require('../../public/imports/folderCatalog');
const localDuck = require('../../public/lib/duckdb');
const { findFiles, searchFiles, nameMatcher } = require('../../public/chat/fileTools');
const duckConnector = require('../../plugins/connectors/duckdb');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-folder-'));
const write = (rel, text) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};

write('2026/q3/invoices.csv', 'invoice_id,customer,amount\nINV-1,Acme,100\nINV-2,Busan Marine,250\n');
write('2026/q4/invoices.csv', 'invoice_id,customer,amount\nINV-9,Gamma,75\n');
write('inquiries.json', JSON.stringify([
  { id: 'Q-1', company: 'Haeundae Build', city: 'Busan', email: 'ops@haeundae.kr' },
  { id: 'Q-2', company: 'North Co', city: 'Seoul', email: 'hi@north.kr' },
]));
// A workbook with two sheets — each becomes its own table.
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
  { vendor: 'Lone Star Hoods', city: 'Dallas', email: 'a@lsh.com', note: 'NFPA 96 certified' },
  { vendor: 'Gulf Vent', city: 'Houston', email: 'b@gv.com', note: '' },
]), 'Dallas');
XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ vendor: 'Bayou Clean', city: 'Houston', email: 'c@bc.com', note: '' }]), 'Houston');
XLSX.writeFile(wb, path.join(root, 'vendors.xlsx'));
// Things the catalog must skip.
write('.hidden/secret.csv', 'a\n1\n');
write('node_modules/pkg/data.csv', 'a\n1\n');
write('credentials.json', '{"key":"x"}');
write('~$vendors.xlsx', 'lock');
write('notes.md', '# not data');
// A file that is old, for the date filter.
const old = write('archive/2024/old_export.csv', 'id,customer\n1,Busan Old\n');
fs.utimesSync(old, new Date('2024-01-01'), new Date('2024-01-01'));

const folderConn = { id: 'c1', name: 'projects', dbType: 'duckdb', connectionType: 'file', fileType: 'folder', fileInfo: { filePath: root, isFolder: true } };
const connections = [folderConn];

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the catalog walks nested folders and names tables after their path', async () => {
  const cat = await folders.catalog(root);
  const names = cat.tables.map((t) => t.name).sort();
  assert.deepStrictEqual(names, [
    't_2026_q3_invoices', 't_2026_q4_invoices', 'archive_2024_old_export', 'inquiries', 'vendors__Dallas', 'vendors__Houston',
  ].sort());
  assert.ok(!cat.tables.some((t) => /hidden|node_modules|credentials|~\$|notes/.test(t.rel)), 'skips hidden, deps, secrets, lock files, non-data');
});

test('a file saved later is a table without re-adding the folder', async () => {
  const p = write('2026/q4/late_arrival.csv', 'id\n1\n');
  try {
    assert.ok((await localDuck.getTables({ dbPath: root })).includes('t_2026_q4_late_arrival'));
  } finally {
    fs.rmSync(p);
  }
});

test('run_query on a folder registers only the tables it names', async () => {
  const rows = await localDuck.runQuery({ dbPath: root, query: 'SELECT customer FROM t_2026_q3_invoices WHERE amount > 200' });
  assert.deepStrictEqual(rows, [{ customer: 'Busan Marine' }]);
  const joined = await localDuck.runQuery({ dbPath: root, query: 'SELECT count(*) AS n FROM vendors__Dallas d JOIN vendors__Houston h ON d.city = h.city' });
  assert.strictEqual(Number(joined[0].n), 1);
  await assert.rejects(localDuck.runQuery({ dbPath: root, query: 'SELECT 1 FROM nowhere' }), /names no table in this folder/);
  const cols = await localDuck.getColumns({ dbPath: root, table: 'inquiries' });
  assert.deepStrictEqual(cols.map((c) => c.name), ['id', 'company', 'city', 'email']);
});

test('a folder connection is read-only through the local lib', async () => {
  await assert.rejects(localDuck.runQuery({ dbPath: root, operation: 'insert', docs: [{ a: 1 }] }), /read-only/);
});

test('the Data Explorer connector lists a folder\'s files as tables', async () => {
  const res = await duckConnector.getTables({ dbPath: root, connectionName: 'projects' }, 'c1');
  assert.ok(res.success, res.message);
  assert.ok(res.tables.some((t) => t.name === 'vendors__Houston' && t.schema === 'projects'));
});

test('find_files filters by glob, format, date and column name', async () => {
  const byGlob = await findFiles(connections, { name: '**/invoices.csv' });
  assert.deepStrictEqual(byGlob.matches.map((m) => m.file).sort(), [path.join('2026', 'q3', 'invoices.csv'), path.join('2026', 'q4', 'invoices.csv')].sort());
  const excel = await findFiles(connections, { format: 'excel' });
  assert.deepStrictEqual(excel.matches.map((m) => m.sheet).sort(), ['Dallas', 'Houston']);
  const recent = await findFiles(connections, { modified_after: '2025-01-01' });
  assert.ok(!recent.matches.some((m) => m.table === 'archive_2024_old_export'));
  const withEmail = await findFiles(connections, { column: 'email' });
  assert.deepStrictEqual(withEmail.matches.map((m) => m.table).sort(), ['inquiries', 'vendors__Dallas', 'vendors__Houston']);
  assert.ok(withEmail.matches.every((m) => m.columns.includes('email')));
});

test('search_files finds a remembered value inside CSV, JSON and Excel, with row numbers', async () => {
  const res = await searchFiles(connections, { text: 'busan' });
  const found = res.matches.map((m) => `${m.table}#${m.row}`).sort();
  assert.deepStrictEqual(found, ['archive_2024_old_export#1', 'inquiries#1', 't_2026_q3_invoices#2']);
  const inq = res.matches.find((m) => m.table === 'inquiries');
  assert.deepStrictEqual(inq.matched_columns, ['city']);
  assert.strictEqual(inq.record.email, 'ops@haeundae.kr');

  const nfpa = await searchFiles(connections, { text: 'NFPA 96', format: 'xlsx' });
  assert.deepStrictEqual(nfpa.matches.map((m) => [m.sheet, m.row, m.record.vendor]), [['Dallas', 1, 'Lone Star Hoods']]);

  const onlyCity = await searchFiles(connections, { text: 'houston', column: 'city' });
  assert.strictEqual(onlyCity.matches.length, 2);
});

test('search_files says when it stopped early', async () => {
  const res = await searchFiles(connections, { text: 'a', limit: 1 });
  assert.strictEqual(res.matches.length, 1);
  assert.strictEqual(res.stopped_at, 'match limit');
});

test('the tools stay inside the user\'s connections', async () => {
  await assert.rejects(searchFiles(connections, { text: 'x', connection: 'someone_else' }), /No local file or folder connection/);
  const none = await findFiles([], {});
  assert.match(none.note, /no folder or local file connections/);
  assert.ok(nameMatcher('*.csv')('a/b/c.csv'));
  assert.ok(!nameMatcher('2026/*.csv')('2026/q3/x.csv'));
  assert.ok(nameMatcher('2026/**/*.csv')('2026/q3/x.csv'));
});

test('a SQL statement only matches whole table names', () => {
  const tables = [{ name: 'orders' }, { name: 'orders_2026' }];
  assert.deepStrictEqual(folders.tablesNamedIn('select * from orders_2026', tables).map((t) => t.name), ['orders_2026']);
  assert.deepStrictEqual(folders.tablesNamedIn('SELECT * FROM "ORDERS"', tables).map((t) => t.name), ['orders']);
});

// ── Reported bugs ───────────────────────────────────────────────────────────

const duck = require('../../public/duckdb');

test('a folder table name maps back to its workbook sheet (Sheet "e2e_e2e__stores" not found)', async () => {
  const p = path.join(root, 'e2e', 'e2e.xlsx');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([{ store: 'S1', city: 'Austin' }]), 'stores');
  XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet([{ sku: 'A' }]), 'items');
  XLSX.writeFile(book, p);
  const single = path.join(root, 'e2e', 'one_sheet.xlsx');
  const one = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(one, XLSX.utils.json_to_sheet([{ k: 1 }]), 'Data 2026');
  XLSX.writeFile(one, single);
  try {
    // The workflow preview passes the file (from the connection's table map) and the table name.
    assert.strictEqual(duck.sheetFor(p, 'e2e_e2e__stores'), 'stores');
    assert.strictEqual(duck.sheetFor(p, 'stores'), 'stores', 'single-file connections still name tables by sheet');
    assert.strictEqual(duck.sheetFor(single, 'e2e_one_sheet'), 'Data 2026', 'a one-sheet workbook resolves to its sheet');
    const head = await duck.readHead(p, 5, null, { sheet: duck.sheetFor(p, 'e2e_e2e__stores') });
    assert.deepStrictEqual(head.rows, [{ store: 'S1', city: 'Austin' }]);
    // Or the folder itself and the table name — how a file added after the connection was saved is reached.
    const cols = await duck.describeLocalSource(root, 'e2e_e2e__stores');
    assert.deepStrictEqual(cols.map((c) => c.name), ['store', 'city']);
    const rows = [];
    for await (const r of duck.streamLocalRows(root, 'e2e_e2e__items')) rows.push(r);
    assert.deepStrictEqual(rows.flat ? rows.flat() : rows, [{ sku: 'A' }]);
  } finally {
    fs.rmSync(path.join(root, 'e2e'), { recursive: true, force: true });
  }
});

test('overlapping folder connections search each file once', async () => {
  const nested = { id: 'c2', name: 'just_2026', dbType: 'duckdb', connectionType: 'file', fileType: 'folder', fileInfo: { filePath: path.join(root, '2026'), isFolder: true } };
  const res = await searchFiles([folderConn, nested], { text: 'busan marine' });
  assert.strictEqual(res.matches.length, 1);
  assert.deepStrictEqual(res.matches[0].also_in, ['just_2026']);
  // Each connection names the file relative to its own folder.
  const own = await findFiles([nested], { name: 'invoices.csv' });
  assert.deepStrictEqual(own.matches.map((m) => m.table).sort(), ['q3_invoices', 'q4_invoices']);
});

test('a transformer reads a folder table by name (registerSource)', async () => {
  const DuckDB = require('../../public/transfomers/DuckDB');
  const ref = await DuckDB.registerSource(root, 't_2026_q3_invoices', null, { connectionName: 'projects' });
  assert.match(ref, /invoices\.csv/);
  const { rows } = await duck.query('SELECT customer FROM t_2026_q3_invoices WHERE amount = 250');
  assert.deepStrictEqual(rows, [{ customer: 'Busan Marine' }]);
});
