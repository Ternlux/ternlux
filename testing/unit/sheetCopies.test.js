/**
 * Google Sheets through a local copy: the tab is copied into app data, the
 * copy is downloaded again only when the sheet was edited, and the assistant's
 * SQL runs on it — with every answer saying how fresh it is.
 *
 *   node --test testing/unit/sheetCopies.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sheetCopies = require('../../public/imports/sheetCopies');
const { runReadOnlyQuery } = require('../../public/chat/chatAssistant');
const { searchFiles } = require('../../public/chat/fileTools');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ternlux-sheets-'));
test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

// A Google Sheets connector stand-in: the sheet's content and last-edited time
// are whatever the test says, and every call is counted.
const sheet = {
  modifiedTime: '2026-11-20T10:00:00.000Z',
  csv: 'company,city,amount\nHaeundae Build,Busan,1200\nNorth Co,Seoul,300\n',
  online: true,
};
const calls = { info: 0, download: 0 };
const connector = {
  getSpreadsheetInfo: async (_config, _id, ref) => {
    calls.info++;
    if (!sheet.online) return { success: false, message: 'getaddrinfo ENOTFOUND www.googleapis.com' };
    return { success: true, spreadsheetId: 'SHEET123', name: 'Leads 2026', modifiedTime: sheet.modifiedTime, ref };
  },
  downloadObject: async () => {
    calls.download++;
    if (!sheet.online) return { success: false, message: 'offline' };
    return { success: true, data: Buffer.from(sheet.csv) };
  },
  listObjects: async () => ({ success: true, containerName: 'Leads 2026', spreadsheetId: 'SHEET123', objects: [{ objectKey: 'Inquiries', rowCount: 3 }, { objectKey: 'Archive', rowCount: 1 }] }),
};
const configure = () => sheetCopies.configure({
  getUserDataDir: () => userData,
  getConnector: (t) => (t === 'google-sheets' ? connector : null),
  getFullConfig: async () => ({ token: 'x' }),
});
configure();

const sheetsConn = { id: 'gs1', name: 'my_sheets', dbType: 'google-sheets', connectionType: 'cloud' };
const helpers = {
  connections: [sheetsConn],
  getFullConfig: async () => ({}),
  pluginManager: { getConnector: () => connector },
};

test('a tab is copied into app data once, and re-downloaded only when the sheet is edited', async () => {
  const first = await sheetCopies.ensureFresh({ connectionId: 'gs1', spreadsheet: 'SHEET123', tab: 'Inquiries' });
  assert.strictEqual(first.refreshed, true);
  assert.ok(sheetCopies.isAppCopy(first.localPath), 'kept inside app data');
  assert.ok(first.localPath.startsWith(path.join(userData, 'sheet-copies')));
  assert.match(first.freshness.source, /Leads 2026 › Inquiries/);
  assert.strictEqual(first.freshness.sheet_last_edited, sheet.modifiedTime);
  assert.deepStrictEqual(calls, { info: 1, download: 1 });

  // Within the throttle window: no Drive call at all.
  await sheetCopies.ensureFresh({ connectionId: 'gs1', spreadsheet: 'SHEET123', tab: 'Inquiries' });
  assert.deepStrictEqual(calls, { info: 1, download: 1 });

  // Later, sheet unchanged: one cheap metadata call, no download.
  configure();
  const same = await sheetCopies.ensureFresh({ connectionId: 'gs1', spreadsheet: 'SHEET123', tab: 'Inquiries' });
  assert.strictEqual(same.refreshed, false);
  assert.deepStrictEqual(calls, { info: 2, download: 1 });

  // The sheet is edited: downloaded again.
  configure();
  sheet.modifiedTime = '2026-11-21T09:30:00.000Z';
  sheet.csv += 'Gamma Ltd,Busan,75\n';
  const changed = await sheetCopies.ensureFresh({ connectionId: 'gs1', spreadsheet: 'SHEET123', tab: 'Inquiries' });
  assert.strictEqual(changed.refreshed, true);
  assert.match(fs.readFileSync(changed.localPath, 'utf8'), /Gamma Ltd/);
  assert.deepStrictEqual(calls, { info: 3, download: 2 });
});

test('offline: the last copy is used and the result says it may be old', async () => {
  configure();
  sheet.online = false;
  try {
    const r = await sheetCopies.ensureFresh({ connectionId: 'gs1', spreadsheet: 'SHEET123', tab: 'Inquiries' });
    assert.strictEqual(r.stale, true);
    assert.match(r.error, /ENOTFOUND/);
    assert.ok(fs.existsSync(r.localPath));
    await assert.rejects(sheetCopies.ensureFresh({ connectionId: 'gs1', spreadsheet: 'SHEET123', tab: 'NeverCopied' }), /Could not read "NeverCopied"/);
  } finally {
    sheet.online = true;
  }
});

test('run_query on a Google Sheets connection runs real SQL on the copy, with freshness', async () => {
  configure();
  const res = await runReadOnlyQuery(helpers, {
    connection: 'my_sheets',
    query: { spreadsheet: 'https://docs.google.com/spreadsheets/d/SHEET123/edit#gid=0', tab: 'Inquiries', sql: "SELECT company, amount FROM sheet WHERE city = 'Busan' ORDER BY amount DESC" },
  });
  assert.deepStrictEqual(res.rows, [{ company: 'Haeundae Build', amount: 1200 }, { company: 'Gamma Ltd', amount: 75 }]);
  assert.strictEqual(typeof res.rows[0].amount, 'number', 'typed, not text');
  assert.strictEqual(res.freshness.sheet_last_edited, sheet.modifiedTime);

  await assert.rejects(runReadOnlyQuery(helpers, { connection: 'my_sheets', query: { spreadsheet: 'SHEET123', tab: 'Inquiries', sql: 'DELETE FROM sheet' } }), /Only a single SELECT/);
  const tabs = await runReadOnlyQuery(helpers, { connection: 'my_sheets', query: { spreadsheet: 'SHEET123' } });
  assert.deepStrictEqual(tabs.tabs.map((t) => t.tab), ['Inquiries', 'Archive']);
  await assert.rejects(runReadOnlyQuery(helpers, { connection: 'my_sheets', query: 'SELECT 1' }), /"spreadsheet"/);
});

test('an imported Sheets copy is refreshed before search_files reads it, and reports freshness', async () => {
  configure();
  const copyPath = sheetCopies.appCopyPath('gs1', 'SHEET123', 'Inquiries');
  const imported = {
    id: 'c-import', name: '[my_sheets] Inquiries.csv', dbType: 'duckdb', connectionType: 'file',
    fileInfo: { filePath: copyPath, tables: ['Inquiries'], tablePaths: { Inquiries: copyPath } },
    cloudSource: { connectionId: 'gs1', dbType: 'google-sheets', containerName: 'SHEET123', objectKey: 'Inquiries', localPath: copyPath },
  };
  sheet.modifiedTime = '2026-11-22T08:00:00.000Z';
  sheet.csv += 'Late Row Inc,Busan,10\n';
  const res = await searchFiles([imported], { text: 'late row' });
  assert.strictEqual(res.matches.length, 1, 'the row added in Sheets is found');
  assert.strictEqual(res.matches[0].freshness.sheet_last_edited, '2026-11-22T08:00:00.000Z');
  assert.strictEqual(res.sources[0].kind, 'google-sheets copy');

  // Deleting the connection removes the copy Ternlux owns — never a file saved elsewhere.
  assert.strictEqual(sheetCopies.removeCopyFor(imported), true);
  assert.ok(!fs.existsSync(copyPath));
  const outside = { ...imported, fileInfo: { filePath: path.join(os.tmpdir(), 'mine.csv') } };
  assert.strictEqual(sheetCopies.removeCopyFor(outside), false);
});
