/**
 * A folder as a data source.
 *
 * The user adds a folder once; every file in it that DuckDB can read — CSV,
 * Excel, JSON, Parquet, Avro — at any depth becomes a table, including files
 * saved there later. A database file (SQLite `.sqlite`/`.sqlite3`/`.db`, or
 * `.duckdb`) contributes one table per table inside it, read in place. Nothing is imported: the catalog is a walk of the folder,
 * redone whenever it is asked for, so it is never stale and there is no index
 * to keep in sync. What IS cached is the expensive part, keyed on each file's
 * size + modified time, so an edited file is re-read and an unchanged one costs
 * nothing:
 *   - a workbook's sheet names (reading the zip index),
 *   - a database file's table names (attaching it), and
 *   - a table's schema (columns, types, a few sample rows), read on first use.
 *
 * Safety: the walk never leaves the folder. Symlinks are not followed, hidden
 * folders and dependency/temp folders are skipped, Excel lock files (~$x.xlsx)
 * are ignored, and files whose names look like secrets are left out. Caps on
 * depth and file count keep a huge tree from stalling the app; when one is hit
 * the catalog says so (`truncated`) rather than pretending it saw everything.
 */

const fs = require('fs');
const path = require('path');

const duck = require('../duckdb');

const MAX_FILES = 5000;
const MAX_DEPTH = 12;

// Folder names never descended into.
const SKIP_DIRS = new Set([
  'node_modules', '__pycache__', '__MACOSX', '$RECYCLE.BIN', 'System Volume Information',
  '.git', '.svn', '.hg',
]);

// File names that look like credentials. They are not data, and a folder of
// exports sometimes carries one along.
const SECRET_NAME = /(^\.env|secret|credential|password|passwd|api[_-]?key|private[_-]?key|id_rsa)/i;

/** True when `p` is an existing directory. */
function isFolder(p) {
  try { return !!p && fs.statSync(p).isDirectory(); } catch { return false; }
}

/** A string usable as an unquoted SQL identifier (shared with duckdb's sheetFor). */
const sanitizeName = (s) => duck.sanitizeFileTableName(s);

/** Is this file one the catalog lists? */
function isCatalogFile(name) {
  if (name.startsWith('.') || name.startsWith('~$')) return false;
  if (SECRET_NAME.test(name)) return false;
  if (duck.isDatabaseFile(name)) return true;
  if (duck.isLegacyWorkbook && duck.isLegacyWorkbook(name)) return false;
  return duck.isReadable(name);
}

/**
 * 'sqlite' or 'duckdb' for a database file the catalog can open, else null.
 * Checked by header, not name alone: `.db` is also what other programs call
 * their own files (Windows' Thumbs.db, for one), and attaching one of those
 * would only fail.
 */
function databaseKind(filePath) {
  if (duck.isSqliteFile(filePath)) return 'sqlite';
  if (!/\.duckdb$/i.test(filePath)) return null;
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(12);
    // A DuckDB file carries "DUCK" at bytes 8..11.
    return fs.readSync(fd, header, 0, 12, 0) === 12 && header.toString('latin1', 8, 12) === 'DUCK' ? 'duckdb' : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

// ---------------------------------------------------------------------------
// Caches, keyed on path + size + mtime
// ---------------------------------------------------------------------------

const sheetCache = new Map();   // key -> string[]
const dbTableCache = new Map(); // key -> string[] (the tables inside a database file)
const schemaCache = new Map();  // key#sheet -> { columns, sampleData }

const statKey = (f) => `${f.path}|${f.size}|${f.mtimeMs}`;

function sheetsOf(file) {
  const key = statKey(file);
  if (sheetCache.has(key)) return sheetCache.get(key);
  let sheets = [];
  try { sheets = duck.listSheets(file.path) || []; } catch { sheets = []; }
  sheetCache.set(key, sheets);
  return sheets;
}

/**
 * The tables inside a database file. Attaching is what reads them, so this is
 * async; a file that cannot be opened (locked by another program, damaged)
 * lists nothing rather than failing the whole folder. Not cached on failure,
 * so a file closed elsewhere shows up on the next walk.
 */
async function databaseTablesOf(file) {
  const key = statKey(file);
  if (dbTableCache.has(key)) return { tables: dbTableCache.get(key) };
  try {
    const tables = await duck.tablesAt(file.path);
    dbTableCache.set(key, tables);
    return { tables };
  } catch (err) {
    return { tables: [], error: whyUnreadable(err) };
  }
}

/** The reason a database file could not be opened, in a line. */
function whyUnreadable(err) {
  const line = String(err?.message || err).split('\n')[0];
  // A file written by a newer DuckDB than the one bundled with the app.
  if (/database file with version number/i.test(line)) {
    return `it was written by a newer version of DuckDB than Ternlux can read (${line.replace(/^.*?Error:\s*/, '')})`;
  }
  if (/(could not set lock|conflicting lock|is locked)/i.test(line)) return `another program has it open (${line})`;
  return line;
}

/**
 * Columns + a few sample rows for one table, cached until the file changes.
 * Returns null (not a throw) for a table DuckDB cannot read, e.g. an empty sheet.
 */
async function schemaOf(table) {
  const key = `${statKey(table)}#${table.sheet || ''}`;
  if (schemaCache.has(key)) return schemaCache.get(key);
  let schema = null;
  try {
    const s = await duck.fileSchema(table.path, { sampleLimit: 3, sheet: table.sheet || null });
    schema = { columns: s.columns.map((c) => ({ name: c.name, type: c.type })), sampleData: s.sampleData };
  } catch {
    schema = null;
  }
  schemaCache.set(key, schema);
  return schema;
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

/**
 * Is this a file whose contents are not on this computer? iCloud Drive (with
 * "Optimise Mac Storage"), OneDrive and Dropbox on macOS leave a "dataless"
 * placeholder: the right name and size, no blocks on disk. Reading one asks the
 * sync client to download the whole file first, and the read() waits for it,
 * for as long as that takes, or forever when sync is off. DuckDB reads on the
 * engine's one shared connection, so a single placeholder in a folder stalls
 * every query in the app. Such files are reported, never opened.
 */
function isCloudOnly(st) {
  return process.platform === 'darwin' && st.size > 0 && st.blocks === 0;
}

/**
 * Every catalog file under `root`, depth-first, with stats. Cloud placeholders
 * (isCloudOnly) are returned apart, in `cloudOnly`. `accept(name)` picks the
 * files (data files by default; chat/codeFiles walks for code), and `skipDirs`
 * adds folder names to leave out.
 * @returns {{ files: Array<{path, rel, name, size, mtimeMs}>, truncated: boolean, skippedDirs: number }}
 */
function walk(root, {
  maxFiles = MAX_FILES, maxDepth = MAX_DEPTH, accept = isCatalogFile, skipDirs = null,
} = {}) {
  const files = [];
  const cloudOnly = [];
  let truncated = false;
  let skippedDirs = 0;
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { skippedDirs++; continue; }
    // Sorted so names (and the de-duplicating suffixes) are stable run to run.
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      // Not followed: a link can point anywhere, including outside the folder.
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name) || (skipDirs && skipDirs.has(e.name))) continue;
        if (depth + 1 > maxDepth) { truncated = true; continue; }
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!e.isFile() || !accept(e.name)) continue;
      if (files.length >= maxFiles) { truncated = true; break; }
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const file = { path: full, rel: path.relative(root, full), name: e.name, size: st.size, mtimeMs: st.mtimeMs };
      if (isCloudOnly(st)) { cloudOnly.push(file); continue; }
      files.push(file);
    }
    if (files.length >= maxFiles && stack.length) { truncated = true; break; }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, truncated, skippedDirs, cloudOnly };
}

/**
 * The folder as tables. One table per file, one per sheet for a workbook with
 * several sheets, one per table for a database file. Names come from the path
 * inside the folder, so `sales/q3/invoices.csv` is `sales_q3_invoices` (`t_` is
 * put in front of a name that would start with a digit), a sheet "Dallas" of
 * `vendors.xlsx` is `vendors__Dallas`, and a table "orders" in `shop.sqlite` is
 * `shop__orders`. Collisions get `_2`, `_3`.
 *
 * `sheet` is what to read inside the file: the sheet of a workbook, or the
 * table of a database (format 'sqlite' / 'duckdb'). duck.tableRef reads either
 * from the same { path, sheet } pair, so callers need not tell them apart.
 *
 * Async because a database file has to be attached to list its tables.
 *
 * @returns {Promise<{ root, files, tables: Array<{name, path, rel, sheet, format, size, modified, mtimeMs}>, truncated, skippedDirs, unreadable: Array<{file, error}> }>}
 */
async function catalog(root, opts = {}) {
  if (!isFolder(root)) throw new Error(`Folder not found: ${root}`);
  const realRoot = fs.realpathSync(root);
  const { files, truncated, skippedDirs, cloudOnly } = walk(realRoot, opts);
  const used = new Set();
  const unique = (base) => {
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`;
    used.add(name.toLowerCase());
    return name;
  };
  const tables = [];
  // Database files that could not be opened: listed rather than dropped
  // without a word, so a folder that "lost" a database says why.
  const unreadable = cloudOnly.map((f) => ({
    file: f.rel,
    error: 'it is stored in the cloud and not downloaded to this computer (download it in Finder to use it)',
  }));
  for (const f of files) {
    if (duck.isDatabaseFile(f.path)) {
      const kind = databaseKind(f.path);
      if (!kind) continue;
      const base = sanitizeName(f.rel.slice(0, f.rel.length - path.extname(f.rel).length));
      const inside = await databaseTablesOf(f);
      if (inside.error) unreadable.push({ file: f.rel, error: inside.error });
      for (const table of inside.tables) {
        tables.push({
          path: f.path, rel: f.rel, format: kind, size: f.size, mtimeMs: f.mtimeMs,
          modified: new Date(f.mtimeMs).toISOString(),
          name: unique(`${base}__${sanitizeName(table)}`), sheet: table,
        });
      }
      continue;
    }
    const format = duck.detectFormat(f.path);
    const base = sanitizeName(f.rel.slice(0, f.rel.length - path.extname(f.rel).length));
    const common = {
      path: f.path, rel: f.rel, format, size: f.size, mtimeMs: f.mtimeMs,
      modified: new Date(f.mtimeMs).toISOString(),
    };
    if (format === 'xlsx') {
      const sheets = sheetsOf(f);
      if (sheets.length <= 1) {
        tables.push({ ...common, name: unique(base), sheet: sheets[0] || null });
      } else {
        for (const sheet of sheets) tables.push({ ...common, name: unique(`${base}__${sanitizeName(sheet)}`), sheet });
      }
    } else {
      tables.push({ ...common, name: unique(base), sheet: null });
    }
  }
  return { root: realRoot, files: files.length, tables, truncated, skippedDirs, unreadable };
}

/** The tables a SQL statement names, matched against the catalog (case-insensitive). */
function tablesNamedIn(sql, tables) {
  const text = String(sql || '');
  const lower = text.toLowerCase();
  return tables.filter((t) => {
    const n = t.name.toLowerCase();
    let i = lower.indexOf(n);
    while (i !== -1) {
      const before = lower[i - 1];
      const after = lower[i + n.length];
      const boundary = (c) => c === undefined || !/[a-z0-9_]/.test(c);
      if (boundary(before) && boundary(after)) return true;
      i = lower.indexOf(n, i + 1);
    }
    return false;
  });
}

/**
 * The table `name` names in the folder at `root`: { path, sheet, ... }.
 * Case-insensitive. Throws, naming a few real tables, when there is none.
 */
async function resolveTable(root, name) {
  const { tables } = await catalog(root);
  const want = String(name || '').toLowerCase();
  const hit = want ? tables.find((t) => t.name.toLowerCase() === want) : tables[0];
  if (hit) return hit;
  const some = tables.slice(0, 10).map((t) => t.name).join(', ');
  throw new Error(`No table "${name}" in folder ${root}${some ? ` — its tables include ${some}` : ' (no readable files)'}.`);
}

/** Folder size summary for the connection form. */
function summarize(cat) {
  const byFormat = {};
  for (const t of cat.tables) byFormat[t.format] = (byFormat[t.format] || 0) + 1;
  return {
    files: cat.files, tables: cat.tables.length, byFormat, truncated: cat.truncated,
    ...(cat.unreadable?.length ? { unreadable: cat.unreadable } : {}),
  };
}

module.exports = {
  isFolder, catalog, walk, isSecretName: (name) => SECRET_NAME.test(name), schemaOf, databaseKind, whyUnreadable, isCloudOnly, tablesNamedIn, sanitizeName, summarize, isCatalogFile, resolveTable,
  MAX_FILES, MAX_DEPTH,
};
