/**
 * Saved answers to "how should this file be read?", kept across app restarts.
 *
 * Working out a file's read expression can mean reading the whole file: the
 * full key set of a JSON file (18.6 s for a 9.7 GB one), the typed columns of
 * an Excel sheet (5.5 s for a 45 MB workbook). The in-memory caches in
 * ./index.js keep that to once per session; this keeps it to once per FILE
 * VERSION, so the Data Explorer's first query after a restart does not pay it
 * again for every file in a folder.
 *
 * An entry is used only while the file has the same modified time AND size it
 * had when the entry was made, with the same header-row setting, under the same
 * DuckDB version and cache format. Anything else is a miss, and the caller
 * works the answer out again and saves the new one.
 *
 * Stored in userData/duckdb-read-cache.json. Outside Electron (scripts, tests)
 * it lives only in memory unless setDirectory() names a folder.
 */

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'duckdb-read-cache.json';
const FORMAT = 1; // bump when a cached value's meaning changes
const MAX_ENTRIES = 2000;
const WRITE_DELAY_MS = 500;

let directory; // undefined = not resolved yet; null = memory only
let entries = null;
let writeTimer = null;

function engineVersion() {
  try {
    // eslint-disable-next-line global-require
    return require('@duckdb/node-api/package.json').version;
  } catch {
    return 'unknown';
  }
}
const STAMP = `${FORMAT}:${engineVersion()}`;

function resolveDirectory() {
  if (directory !== undefined) return directory;
  try {
    // eslint-disable-next-line global-require
    const { app } = require('electron');
    directory = app && typeof app.getPath === 'function' ? app.getPath('userData') : null;
  } catch {
    directory = null;
  }
  return directory;
}

const filePath = () => (resolveDirectory() ? path.join(directory, FILE_NAME) : null);

function load() {
  if (entries) return entries;
  entries = new Map();
  const file = filePath();
  if (!file) return entries;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.stamp === STAMP && saved.entries && typeof saved.entries === 'object') {
      for (const [key, entry] of Object.entries(saved.entries)) entries.set(key, entry);
    }
  } catch {
    // Missing or unreadable: start empty, and the next save replaces it.
  }
  return entries;
}

function writeNow() {
  writeTimer = null;
  const file = filePath();
  if (!file || !entries) return;
  // Keep the most recently used entries when over the cap.
  const kept = [...entries].sort((a, b) => (b[1].usedAt || 0) - (a[1].usedAt || 0)).slice(0, MAX_ENTRIES);
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ stamp: STAMP, entries: Object.fromEntries(kept) }), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    console.warn('[duckdb] could not save the read cache:', err.message);
  }
}

function scheduleWrite() {
  if (!filePath() || writeTimer) return;
  writeTimer = setTimeout(writeNow, WRITE_DELAY_MS);
  if (typeof writeTimer.unref === 'function') writeTimer.unref();
}

/** What identifies this version of the file; null when it cannot be read. */
function fingerprint(target, headerRow) {
  try {
    const st = fs.statSync(target);
    return { mtimeMs: st.mtimeMs, size: st.size, headerRow: headerRow || 1 };
  } catch {
    return null;
  }
}

const keyFor = (kind, target, sheet) => `${kind}|${path.resolve(target)}|${sheet || ''}`;

/**
 * The saved value for (kind, file, sheet), or undefined when there is none or
 * the file has changed since it was saved.
 */
function get(kind, target, { sheet = null, headerRow = 1 } = {}) {
  const map = load();
  const key = keyFor(kind, target, sheet);
  const entry = map.get(key);
  if (!entry) return undefined;
  const now = fingerprint(target, headerRow);
  if (!now || entry.mtimeMs !== now.mtimeMs || entry.size !== now.size || entry.headerRow !== now.headerRow) {
    map.delete(key);
    scheduleWrite();
    return undefined;
  }
  entry.usedAt = Date.now();
  return entry.value;
}

/** Save the value worked out for this version of the file. */
function set(kind, target, value, { sheet = null, headerRow = 1 } = {}) {
  const now = fingerprint(target, headerRow);
  if (!now) return;
  load().set(keyFor(kind, target, sheet), { ...now, value, usedAt: Date.now() });
  scheduleWrite();
}

/** Write any pending change now (app quit, tests). */
function flush() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeNow();
  }
}

/** Point the cache at a folder (null = memory only) and forget what is loaded. Tests and scripts. */
function setDirectory(dir) {
  flush();
  directory = dir;
  entries = null;
}

module.exports = { get, set, flush, setDirectory, FILE_NAME };
