/**
 * Local copies of Google Sheets tabs, kept fresh.
 *
 * Analysis never runs against the Sheets API row by row: a tab is downloaded
 * as CSV into Ternlux's own app-data folder and DuckDB reads that file — the
 * same path every local file takes, so the assistant gets real SQL, real
 * types, and search_files works on it.
 *
 * The copy is refreshed only when the sheet changed. Before a copy is read,
 * one cheap Drive call asks for the spreadsheet's last-edited time; the tab is
 * downloaded again only when that is newer than the copy (or there is no copy).
 * Repeated reads within THROTTLE_MS reuse the last answer, so one chat turn
 * that queries a sheet five times costs one Drive call, not five.
 *
 * If Drive cannot be reached (offline, token revoked) the existing copy is
 * used and the result says so (`stale: true`, `error`), so an answer can tell
 * the user it may be out of date instead of silently using old data.
 *
 * State (last-edited time and when each copy was read) lives beside the copies
 * in <userData>/sheet-copies/state.json.
 */

const fs = require('fs');
const path = require('path');

const THROTTLE_MS = 30 * 1000;
const COPIES_DIR = 'sheet-copies';

let deps = null; // { getUserDataDir, getConnector(dbType), getFullConfig(connectionId) }
const lastCheck = new Map(); // key -> { at, result }

const safe = (s) => String(s || '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || '_';
const keyOf = (connectionId, spreadsheetId, tab) => `${connectionId}|${spreadsheetId}|${tab}`;

function configure(d) { deps = d; lastCheck.clear(); }

function copiesRoot() {
  if (!deps) throw new Error('sheetCopies is not configured');
  return path.join(deps.getUserDataDir(), COPIES_DIR);
}

/** Where Ternlux keeps the copy of one tab: inside the app's data folder. */
function appCopyPath(connectionId, spreadsheetId, tab) {
  return path.join(copiesRoot(), safe(connectionId), safe(spreadsheetId), `${safe(tab)}.csv`);
}

/** True when `p` is a copy Ternlux owns (and may delete with its connection). */
function isAppCopy(p) {
  if (!p || !deps) return false;
  const rel = path.relative(copiesRoot(), path.resolve(p));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function statePath() { return path.join(copiesRoot(), 'state.json'); }
function readState() {
  try { return JSON.parse(fs.readFileSync(statePath(), 'utf8')); } catch (_) { return {}; }
}
function writeState(state) {
  fs.mkdirSync(copiesRoot(), { recursive: true });
  const tmp = `${statePath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath());
}

/** What the answer should say about how fresh a copy is. */
function freshnessOf(connectionId, spreadsheetId, tab) {
  const s = readState()[keyOf(connectionId, spreadsheetId, tab)];
  if (!s) return null;
  return {
    source: `Google Sheets › ${s.spreadsheetName || spreadsheetId} › ${tab}`,
    sheet_last_edited: s.sheetModified || null,
    copy_read_at: s.readAt || null,
  };
}

/** Write bytes to `dest` atomically, so a reader never sees half a file. */
function writeAtomic(dest, data) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, Buffer.from(data));
  fs.renameSync(tmp, dest);
}

/**
 * Make sure the local copy of one tab is current, downloading it only if the
 * sheet changed since the copy was made.
 *
 * @param {object} p
 * @param {string} p.connectionId  the Google Sheets connection
 * @param {string} p.spreadsheet   spreadsheet id (or link / title the connector resolves)
 * @param {string} p.tab           tab name
 * @param {string} [p.localPath]   where the copy lives; defaults to the app-data copy path
 * @param {string} [p.dbType]      'google-sheets'
 * @returns {Promise<{ localPath, refreshed, stale, error?, freshness }>}
 */
async function ensureFresh({ connectionId, spreadsheet, tab, localPath = null, dbType = 'google-sheets' }) {
  if (!deps) throw new Error('sheetCopies is not configured');
  if (!connectionId || !spreadsheet || !tab) throw new Error('A Google Sheets copy needs a connection, a spreadsheet and a tab.');
  const connector = deps.getConnector(dbType);
  if (!connector || typeof connector.downloadObject !== 'function') {
    throw new Error(`The ${dbType} connector is not installed.`);
  }
  // Throttled on the coordinates as given, BEFORE any Drive call, so a burst of
  // reads in one chat turn costs one call.
  const throttleKey = keyOf(connectionId, spreadsheet, tab);
  const recent = lastCheck.get(throttleKey);
  if (recent && Date.now() - recent.at < THROTTLE_MS && fs.existsSync(recent.result.localPath)) {
    return { ...recent.result, refreshed: false };
  }
  const remember = (result) => { lastCheck.set(throttleKey, { at: Date.now(), result }); return result; };

  const config = await deps.getFullConfig(connectionId);
  if (!config) throw new Error(`Google Sheets connection not found: ${connectionId}`);

  // The spreadsheet's id and last-edited time, in one Drive call.
  let info = null;
  let infoError = null;
  if (typeof connector.getSpreadsheetInfo === 'function') {
    const r = await connector.getSpreadsheetInfo(config, connectionId, spreadsheet);
    if (r && r.success) info = r; else infoError = (r && r.message) || 'could not reach Google Drive';
  }
  const spreadsheetId = (info && info.spreadsheetId) || spreadsheet;
  const key = keyOf(connectionId, spreadsheetId, tab);
  const dest = localPath || appCopyPath(connectionId, spreadsheetId, tab);


  const state = readState();
  const prev = state[key];
  const haveCopy = fs.existsSync(dest);
  const changed = !haveCopy || !prev || !info || !prev.sheetModified
    || Date.parse(info.modifiedTime) > Date.parse(prev.sheetModified);

  // Drive unreachable but a copy exists: use it, and say it may be old.
  if (!info && haveCopy && prev) {
    const result = { localPath: dest, refreshed: false, stale: true, error: infoError, freshness: freshnessOf(connectionId, spreadsheetId, tab) };
    return remember(result);
  }

  let refreshed = false;
  if (changed) {
    const dl = await connector.downloadObject(config, connectionId, spreadsheetId, tab);
    if (!dl || !dl.success) {
      if (haveCopy) {
        const result = { localPath: dest, refreshed: false, stale: true, error: (dl && dl.message) || 'download failed', freshness: freshnessOf(connectionId, spreadsheetId, tab) };
        return remember(result);
      }
      throw new Error(`Could not read "${tab}" from Google Sheets: ${(dl && dl.message) || 'download failed'}`);
    }
    writeAtomic(dest, dl.data);
    refreshed = true;
  }

  state[key] = {
    localPath: dest,
    spreadsheetName: (info && info.name) || (prev && prev.spreadsheetName) || null,
    sheetModified: (info && info.modifiedTime) || (prev && prev.sheetModified) || null,
    readAt: refreshed || !prev ? new Date().toISOString() : prev.readAt,
    checkedAt: new Date().toISOString(),
  };
  writeState(state);

  const result = {
    localPath: dest, refreshed, stale: !info, ...(infoError ? { error: infoError } : {}),
    freshness: freshnessOf(connectionId, spreadsheetId, tab),
  };
  return remember(result);
}

/** The Google Sheets coordinates of a saved copy connection, or null for any other connection. */
function sheetSourceOf(conn) {
  const cs = conn && conn.cloudSource;
  if (!cs || String(cs.dbType || '').toLowerCase() !== 'google-sheets') return null;
  const tab = cs.objectKey || String(cs.objectName || '').replace(/\.csv$/i, '');
  if (!cs.connectionId || !cs.containerName || !tab) return null;
  return {
    connectionId: cs.connectionId,
    spreadsheet: cs.containerName,
    tab,
    localPath: (conn.fileInfo && conn.fileInfo.filePath) || cs.localPath || null,
  };
}

/**
 * Refresh the copy behind a saved connection, if it is a Google Sheets copy.
 * Never throws: a failed refresh leaves the existing copy in use, reported.
 * @returns {Promise<object|null>} ensureFresh's result, or null for other connections
 */
async function refreshConnectionCopy(conn) {
  const src = sheetSourceOf(conn);
  if (!src) return null;
  try {
    return await ensureFresh(src);
  } catch (err) {
    return { localPath: src.localPath, refreshed: false, stale: true, error: err.message, freshness: null };
  }
}

/** Delete a copy Ternlux owns (never a file the user chose to save elsewhere). */
function removeCopyFor(conn) {
  const src = sheetSourceOf(conn);
  if (!src || !isAppCopy(src.localPath)) return false;
  try { fs.rmSync(src.localPath, { force: true }); } catch (_) { return false; }
  const state = readState();
  for (const k of Object.keys(state)) if (state[k].localPath === src.localPath) delete state[k];
  try { writeState(state); } catch (_) { /* state is advisory */ }
  return true;
}

module.exports = {
  configure, appCopyPath, isAppCopy, ensureFresh, refreshConnectionCopy, sheetSourceOf,
  freshnessOf, removeCopyFor, THROTTLE_MS,
};
