/**
 * find_files and search_files — the assistant's way into the user's local data.
 *
 * Modelled on how coding agents find code (Glob, then Grep, then read the part
 * that matters), adapted to data: Excel and Parquet are not text, so content is
 * searched through DuckDB, and "reading" a file means querying it.
 *
 * Scope is the user's own choice and nothing else: their FOLDER connections
 * (every readable file under the folder, at any depth — imports/folderCatalog)
 * and their single-file local connections. No other path on the machine is
 * reachable from here, and both tools only read.
 *
 * Results are small on purpose — paths, counts and the matching rows, capped —
 * so the model narrows step by step instead of flooding its context, and every
 * match names connection › file › sheet › row, which is what the answer cites.
 */

const fs = require('fs');
const path = require('path');

const duck = require('../duckdb');
const folders = require('../imports/folderCatalog');
const sheetCopies = require('../imports/sheetCopies');
const codeFiles = require('./codeFiles');

const FIND_LIMIT = 50;
const FIND_SCHEMA_READS = 200;       // files whose columns find_files may read for a `column` filter
const SEARCH_MAX_TABLES = 200;       // tables search_files may scan in one call
const SEARCH_MAX_MS = 20000;         // time budget, checked between tables
const SEARCH_PER_TABLE = 10;         // matching rows kept per table
const SEARCH_LIMIT = 30;             // default matching rows returned in all
const SEARCH_LIMIT_MAX = 100;
const VALUE_CHARS = 200;

const lc = (s) => String(s ?? '').toLowerCase();

function clipValue(v) {
  if (typeof v === 'string' && v.length > VALUE_CHARS) return `${v.slice(0, VALUE_CHARS - 1)}…`;
  return v;
}

/** A glob ("**" any depth, "*" within a folder, "?" one char) or a plain substring. */
function nameMatcher(pattern) {
  if (!pattern) return () => true;
  const p = String(pattern).replace(/\\/g, '/');
  if (!/[*?]/.test(p)) {
    const needle = lc(p);
    return (rel) => lc(rel).includes(needle);
  }
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*' && p[i + 1] === '*') { re += '.*'; i++; if (p[i + 1] === '/') i++; continue; }
    if (c === '*') { re += '[^/]*'; continue; }
    if (c === '?') { re += '[^/]'; continue; }
    re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A pattern without a folder part matches the file name at any depth.
  const anchored = p.includes('/') ? `^${re}$` : `(^|/)${re}$`;
  const rx = new RegExp(anchored, 'i');
  return (rel) => rx.test(String(rel).replace(/\\/g, '/'));
}

function parseDate(v, label) {
  if (v === undefined || v === null || v === '') return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`${label} must be a date like 2026-11-01`);
  return t;
}

const isLocalFileConnection = (c) => c
  && String(c.dbType || '').toLowerCase() === 'duckdb'
  && (c.fileInfo?.filePath || c.localPath);

/**
 * Every table the user's local connections expose, with where it lives.
 * Folder connections are walked now, so files saved since are included.
 */
async function localTables(connections, { connection = null } = {}) {
  const want = connection ? lc(connection) : null;
  const tables = [];
  const sources = [];
  for (const c of connections || []) {
    if (!isLocalFileConnection(c)) continue;
    if (want && lc(c.name) !== want && lc(c.id || c._id) !== want) continue;
    const root = c.fileInfo?.filePath || c.localPath;
    if (folders.isFolder(root)) {
      let cat;
      try { cat = await folders.catalog(root); } catch (err) {
        sources.push({ connection: c.name, kind: 'folder', root, error: err.message });
        continue;
      }
      sources.push({
        connection: c.name, kind: 'folder', root: cat.root, files: cat.files, truncated: cat.truncated || undefined,
        unreadable: cat.unreadable?.length ? cat.unreadable : undefined,
      });
      for (const t of cat.tables) tables.push({ ...t, connection: c.name });
      continue;
    }
    // A Google Sheets copy is brought up to date (downloaded again only if the
    // sheet was edited) before it is listed or searched.
    const sync = c.cloudSource ? await sheetCopies.refreshConnectionCopy(c) : null;
    if (!duck.isReadable(root)) continue; // a database file: reached through run_query, not searched here
    const paths = c.fileInfo?.tablePaths && Object.keys(c.fileInfo.tablePaths).length
      ? c.fileInfo.tablePaths
      : { [(c.fileInfo?.tables || [])[0] || path.basename(root, path.extname(root))]: root };
    const sheets = c.fileInfo?.tableSheets || {};
    let any = false;
    for (const [name, p] of Object.entries(paths)) {
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      any = true;
      tables.push({
        connection: c.name, name, path: p, rel: path.basename(p), sheet: sheets[name] || null,
        format: duck.detectFormat(p), size: st.size, mtimeMs: st.mtimeMs, modified: new Date(st.mtimeMs).toISOString(),
        ...(sync && sync.freshness ? { freshness: sync.freshness } : {}),
      });
    }
    sources.push({
      connection: c.name, kind: sync ? 'google-sheets copy' : 'file', root, missing: any ? undefined : true,
      ...(sync && sync.freshness ? { freshness: sync.freshness } : {}),
      ...(sync && sync.stale ? { stale: true, note: `Google Drive could not be reached (${sync.error || 'unknown error'}); the last copy was used.` } : {}),
    });
  }
  if (want && sources.length === 0) {
    throw new Error(`No local file or folder connection named "${connection}". These tools search folder and file connections only.`);
  }
  // The same file can be reached twice — a folder and a subfolder of it added
  // as separate connections, or a file added on its own as well. Each file
  // (and sheet) is listed and searched once, under the first connection that
  // reaches it, with the others named in `also_in`.
  const byFile = new Map();
  const unique = [];
  for (const t of tables) {
    let real = t.path;
    try { real = fs.realpathSync(t.path); } catch { /* keep the path as given */ }
    const key = `${real}#${t.sheet || ''}`;
    const first = byFile.get(key);
    if (first) {
      if (first.connection !== t.connection && !(first.also_in || []).includes(t.connection)) {
        first.also_in = [...(first.also_in || []), t.connection];
      }
      continue;
    }
    byFile.set(key, t);
    unique.push(t);
  }
  return { tables: unique, sources };
}

function applyFilters(tables, args) {
  const match = nameMatcher(args.name);
  const fmt = args.format ? lc(args.format) : null;
  const after = parseDate(args.modified_after, 'modified_after');
  const before = parseDate(args.modified_before, 'modified_before');
  return tables.filter((t) => match(t.rel)
    && (!fmt || lc(t.format) === fmt || (fmt === 'excel' && t.format === 'xlsx'))
    && (after === null || t.mtimeMs >= after)
    && (before === null || t.mtimeMs <= before));
}

const isDatabaseFormat = (format) => format === 'sqlite' || format === 'duckdb';

const where = (t) => ({
  connection: t.connection, table: t.name, file: t.rel,
  // For a SQLite / DuckDB file, `sheet` holds the table inside it.
  ...(t.sheet ? (isDatabaseFormat(t.format) ? { table_in_file: t.sheet } : { sheet: t.sheet }) : {}),
  ...(t.also_in ? { also_in: t.also_in } : {}),
  ...(t.freshness ? { freshness: t.freshness } : {}),
});

/**
 * find_files { connection?, name?, format?, modified_after?, modified_before?, column?, limit? }
 * Newest first. `column` reads each candidate's columns (cached per file version).
 */
async function findFiles(connections, args = {}, { code = true } = {}) {
  // A code format or a code-file pattern ("*.py") lists scripts, not tables.
  // Off for the MCP server, which offers data files only.
  if (code && codeFiles.wantsCode(args)) return codeFiles.findCode(connections, args, nameMatcher);
  const { tables, sources } = await localTables(connections, args);
  if (sources.length === 0) {
    return { matches: [], total: 0, note: 'The user has no folder or local file connections. Suggest adding a folder connection.' };
  }
  let hits = applyFilters(tables, args).sort((a, b) => b.mtimeMs - a.mtimeMs);
  let columnNote;
  const colWanted = args.column ? lc(args.column) : null;
  const columnsOf = new Map();
  if (colWanted) {
    const checked = hits.slice(0, FIND_SCHEMA_READS);
    const kept = [];
    for (const t of checked) {
      const schema = await folders.schemaOf(t);
      const cols = schema ? schema.columns.map((c) => c.name) : [];
      if (cols.some((n) => lc(n).includes(colWanted))) { kept.push(t); columnsOf.set(t, cols); }
    }
    if (hits.length > checked.length) {
      columnNote = `Checked columns on the newest ${checked.length} of ${hits.length} files; narrow with name, format or a date to check the rest.`;
    }
    hits = kept;
  }
  const limit = Math.min(Math.max(1, Number(args.limit) || FIND_LIMIT), 200);
  return {
    total: hits.length,
    shown: Math.min(hits.length, limit),
    matches: hits.slice(0, limit).map((t) => ({
      ...where(t), format: t.format, size: t.size, modified: t.modified,
      ...(columnsOf.has(t) ? { columns: columnsOf.get(t) } : {}),
    })),
    sources,
    ...(columnNote ? { note: columnNote } : {}),
    hint: 'Query a match with run_query on its connection, naming its table; search inside files with search_files.',
  };
}

/**
 * search_files { text, connection?, name?, format?, modified_after?, modified_before?, column?, limit? }
 * Finds rows containing `text` (case-insensitive) in any column, or in the
 * columns whose names contain `column`. Bounded by table count, a time budget
 * and the match limit; says which bound stopped it.
 */
async function searchFiles(connections, args = {}, { savedValues = [], code = true } = {}) {
  // In code files the search is line by line, like grep.
  if (code && codeFiles.wantsCode(args)) return codeFiles.grepCode(connections, args, nameMatcher, { savedValues });
  const text = String(args.text ?? '').trim();
  if (!text) throw new Error('text is required');
  const { tables, sources } = await localTables(connections, args);
  if (sources.length === 0) {
    return { matches: [], note: 'The user has no folder or local file connections. Suggest adding a folder connection.' };
  }
  const candidates = applyFilters(tables, args).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = Math.min(Math.max(1, Number(args.limit) || SEARCH_LIMIT), SEARCH_LIMIT_MAX);
  const colWanted = args.column ? lc(args.column) : null;
  const needle = lc(text);
  const started = Date.now();
  const matches = [];
  const unreadable = [];
  let searched = 0;
  let stopped = null;

  for (const t of candidates) {
    if (searched >= SEARCH_MAX_TABLES) { stopped = 'table limit'; break; }
    if (Date.now() - started > SEARCH_MAX_MS) { stopped = 'time limit'; break; }
    if (matches.length >= limit) { stopped = 'match limit'; break; }
    searched++;
    const schema = await folders.schemaOf(t);
    if (!schema) { unreadable.push(t.rel + (t.sheet ? ` › ${t.sheet}` : '')); continue; }
    const cols = schema.columns.map((c) => c.name)
      .filter((n) => n !== '__row' && (!colWanted || lc(n).includes(colWanted)));
    if (cols.length === 0) continue;
    const test = cols
      .map((n) => `contains(lower(CAST(${duck.quoteIdentifier(n)} AS VARCHAR)), $1)`)
      .join(' OR ');
    let rows;
    try {
      const ref = await duck.tableRef(t.path, null, { sheet: t.sheet || null });
      ({ rows } = await duck.query(
        `SELECT * FROM (SELECT row_number() OVER () AS __row, * FROM ${ref}) WHERE ${test} LIMIT ${SEARCH_PER_TABLE + 1}`,
        { params: [needle] },
      ));
    } catch (err) {
      unreadable.push(`${t.rel}${t.sheet ? ` › ${t.sheet}` : ''}: ${String(err.message).split('\n')[0]}`);
      continue;
    }
    const more = rows.length > SEARCH_PER_TABLE;
    for (const r of rows.slice(0, SEARCH_PER_TABLE)) {
      if (matches.length >= limit) break;
      const { __row, ...record } = r;
      const matched = cols.filter((n) => lc(record[n]).includes(needle));
      const shown = {};
      for (const [k, v] of Object.entries(record).slice(0, 25)) shown[k] = clipValue(v);
      matches.push({ ...where(t), row: Number(__row), matched_columns: matched, record: shown });
    }
    if (more) {
      matches[matches.length - 1].more_in_this_table = true;
    }
  }

  return {
    text,
    matches,
    searched_tables: searched,
    candidate_tables: candidates.length,
    ...(stopped ? { stopped_at: stopped, note: `Stopped at the ${stopped} after ${searched} of ${candidates.length} tables (newest first). Narrow with name, format, a date or column to search the rest.` } : {}),
    ...(unreadable.length ? { unreadable: unreadable.slice(0, 20) } : {}),
    row_note: '`row` is the data row number in the file, counting from 1 below the header.',
    sources,
  };
}

/** read_file — a code or text file in a folder connection (chat/codeFiles). */
function readFile(connections, args = {}, opts = {}) {
  return codeFiles.readCode(connections, args, opts);
}

module.exports = { findFiles, searchFiles, readFile, nameMatcher, localTables };
