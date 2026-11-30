/**
 * run_query against Google Sheets, through a local copy.
 *
 * The Sheets API hands back every cell as text, and the chat used to see the
 * first 50 of them — so on a 1,233-row tab the assistant guessed at columns and
 * categories (reported by a tester). Instead, the tab is copied into Ternlux's
 * app data as CSV (imports/sheetCopies.js — re-downloaded only when the sheet
 * was edited) and the assistant's SQL runs on that copy in DuckDB, with real
 * types and every row.
 *
 * Query shape for a Google Sheets connection:
 *   { spreadsheet: <id, link or title>, tab: <tab name>, sql?: "SELECT … FROM sheet …" }
 * In the SQL the tab is the table `sheet`. Without `tab`, the spreadsheet's tabs
 * are listed; without `sql`, the first rows are returned.
 *
 * Every result says where the rows came from and how fresh they are, so the
 * answer can tell the user "read 2 min ago, sheet edited 10:42".
 */

const sheetCopies = require('../imports/sheetCopies');
const duck = require('../duckdb');

const lc = (s) => String(s ?? '').toLowerCase();

/** The saved connection a run_query `connection` argument names. */
function findConnection(connections, ref) {
  const want = lc(ref);
  return (connections || []).find((c) => lc(c.id || c._id) === want || lc(c.name) === want) || null;
}

const isSheetsConnection = (conn) => !!conn && lc(conn.dbType) === 'google-sheets';

/** A Docs link or a bare id/title, reduced to what the connector resolves. */
function spreadsheetRef(v) {
  const m = String(v || '').match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : String(v || '').trim();
}

function parseQuery(query) {
  if (query && typeof query === 'object') return query;
  const text = String(query ?? '').trim();
  if (text.startsWith('{')) {
    try { return JSON.parse(text); } catch (_) { /* fall through */ }
  }
  return { sql: text };
}

async function querySheet(helpers, conn, args, maxRows) {
  const q = parseQuery(args.query);
  const spreadsheet = spreadsheetRef(q.spreadsheet || q.spreadsheetId || q.containerName);
  const tab = String(q.tab || q.sheetName || q.sheet || '').trim();
  const connectionId = conn.id || conn._id;

  if (!spreadsheet) {
    throw new Error('For a Google Sheets connection, query is { "spreadsheet": <id or link>, "tab": <tab name>, "sql": "SELECT … FROM sheet" }. '
      + 'get_tables lists this account\'s spreadsheets (id and name); a link the user pasted works too.');
  }

  if (!tab) {
    const connector = helpers.pluginManager && helpers.pluginManager.getConnector('google-sheets');
    if (!connector || typeof connector.listObjects !== 'function') throw new Error('The Google Sheets connector is not installed.');
    const config = await helpers.getFullConfig(connectionId);
    const listed = await connector.listObjects(config, connectionId, spreadsheet);
    if (!listed || !listed.success) throw new Error(`Could not open that spreadsheet: ${(listed && listed.message) || 'unknown error'}`);
    return {
      spreadsheet: listed.containerName || spreadsheet,
      spreadsheetId: listed.spreadsheetId || spreadsheet,
      tabs: (listed.objects || []).map((o) => ({ tab: o.objectKey, rows: o.rowCount ? o.rowCount - 1 : undefined })),
      note: 'Pick a tab and query it: { "spreadsheet", "tab", "sql": "SELECT … FROM sheet" }.',
    };
  }

  const copy = await sheetCopies.ensureFresh({ connectionId, spreadsheet, tab });
  const ref = await duck.tableRef(copy.localPath, 'csv');
  const sql = String(q.sql || '').trim();
  let result;
  if (sql) {
    const verdict = await duck.parsesAsSelectQuery(sql);
    if (!verdict || !verdict.ok) {
      throw new Error(`Only a single SELECT runs on a Google Sheets copy${verdict && verdict.message ? `: ${verdict.message}` : ''}. Name the tab as the table \`sheet\`.`);
    }
    await duck.exec(`CREATE OR REPLACE VIEW "sheet" AS SELECT * FROM ${ref}`);
    result = await duck.queryUpTo(sql, maxRows);
  } else {
    result = await duck.queryUpTo(`SELECT * FROM ${ref}`, maxRows);
  }
  return {
    rowCount: result.rows.length,
    rows: result.rows,
    ...(result.truncated ? { truncated: true } : {}),
    freshness: copy.freshness,
    ...(copy.stale ? { stale: true, note: `Google Drive could not be reached (${copy.error || 'unknown error'}); these rows are from the last copy.` } : {}),
  };
}

/** Freshness for a saved Google Sheets copy connection (null for anything else). */
function copyFreshness(conn) {
  const src = sheetCopies.sheetSourceOf(conn);
  if (!src) return null;
  try { return sheetCopies.freshnessOf(src.connectionId, src.spreadsheet, src.tab); } catch (_) { return null; }
}

module.exports = { querySheet, copyFreshness, findConnection, isSheetsConnection, spreadsheetRef };
