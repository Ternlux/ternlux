/**
 * A folder as a data source.
 *
 * The user adds a folder once; every file in it that DuckDB can read — CSV,
 * Excel, JSON, Parquet, Avro — at any depth becomes a table, including files
 * saved there later. Nothing is imported: the catalog is a walk of the folder,
 * redone whenever it is asked for, so it is never stale and there is no index
 * to keep in sync. What IS cached is the expensive part, keyed on each file's
 * size + modified time, so an edited file is re-read and an unchanged one costs
 * nothing:
 *   - a workbook's sheet names (reading the zip index), and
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
  if (duck.isDatabaseFile(name)) return false;
  if (duck.isLegacyWorkbook && duck.isLegacyWorkbook(name)) return false;
  return duck.isReadable(name);
}

// ---------------------------------------------------------------------------
// Caches, keyed on path + size + mtime
// ---------------------------------------------------------------------------

const sheetCache = new Map();   // key -> string[]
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
 * Every catalog file under `root`, depth-first, with stats.
 * @returns {{ files: Array<{path, rel, name, size, mtimeMs}>, truncated: boolean, skippedDirs: number }}
 */
function walk(root, { maxFiles = MAX_FILES, maxDepth = MAX_DEPTH } = {}) {
  const files = [];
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
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        if (depth + 1 > maxDepth) { truncated = true; continue; }
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!e.isFile() || !isCatalogFile(e.name)) continue;
      if (files.length >= maxFiles) { truncated = true; break; }
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      files.push({ path: full, rel: path.relative(root, full), name: e.name, size: st.size, mtimeMs: st.mtimeMs });
    }
    if (files.length >= maxFiles && stack.length) { truncated = true; break; }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, truncated, skippedDirs };
}

/**
 * The folder as tables. One table per file, one per sheet for a workbook with
 * several sheets. Names come from the path inside the folder, so
 * `sales/q3/invoices.csv` is `sales_q3_invoices` (`t_` is put in front of a name that would start with a digit) and a sheet "Dallas" of
 * `vendors.xlsx` is `vendors__Dallas`. Collisions get `_2`, `_3`.
 *
 * @returns {{ root, files, tables: Array<{name, path, rel, sheet, format, size, modified, mtimeMs}>, truncated, skippedDirs }}
 */
function catalog(root, opts = {}) {
  if (!isFolder(root)) throw new Error(`Folder not found: ${root}`);
  const realRoot = fs.realpathSync(root);
  const { files, truncated, skippedDirs } = walk(realRoot, opts);
  const used = new Set();
  const unique = (base) => {
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}_${i}`;
    used.add(name.toLowerCase());
    return name;
  };
  const tables = [];
  for (const f of files) {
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
  return { root: realRoot, files: files.length, tables, truncated, skippedDirs };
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
function resolveTable(root, name) {
  const { tables } = catalog(root);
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
  return { files: cat.files, tables: cat.tables.length, byFormat, truncated: cat.truncated };
}

module.exports = {
  isFolder, catalog, schemaOf, tablesNamedIn, sanitizeName, summarize, isCatalogFile, resolveTable,
  MAX_FILES, MAX_DEPTH,
};
