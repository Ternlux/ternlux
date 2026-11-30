/**
 * Is this query read-only? Decided by rules, not by an AI model, so run_query
 * works without an AI key and gives the same answer every time.
 *
 * SQL is checked two ways, and both must agree:
 *
 *   1. A token scan that reads the text the way THAT database does: its string
 *      quotes and escapes, its comment syntax (MySQL's `-- ` needs a space,
 *      `/*! … *\/` is executed, `#` starts a comment), dollar quoting. Strings,
 *      quoted identifiers and comments are dropped, then every statement must
 *      start with a read verb and no write keyword or side-effect function may
 *      appear anywhere — which also catches data-modifying CTEs
 *      (`WITH d AS (DELETE … RETURNING *) SELECT …`), `SELECT … INTO`, and
 *      T-SQL batches that run a second statement without a semicolon.
 *      Where the database's reading is ambiguous to us (nested block comments,
 *      backslash escapes), every plausible reading is scanned and all must pass.
 *   2. node-sql-parser, with the connection's own grammar (the one the Data
 *      Explorer validates against). When it parses, every statement must be a
 *      SELECT with no INTO target and no write node anywhere in the tree. Its
 *      grammars do not model every vendor extension (DuckDB's `FROM t` first,
 *      QUALIFY, PIVOT…), so a statement it cannot parse is judged by the scan
 *      alone — the scan is the stricter of the two.
 *
 * MongoDB, vector stores and REST connections take JSON objects and are checked
 * by operation and HTTP method instead.
 *
 * Anything unreadable — an unterminated string or comment, an unknown
 * operation — is refused. A refusal always says why.
 *
 * What no static check can see: a user-defined database function that writes
 * when SELECTed (`SELECT my_cleanup()`). The real guarantee for that is a
 * read-only database user.
 */

const { Parser } = require('node-sql-parser');

const sqlParser = new Parser();

// node-sql-parser grammar per Ternlux dbType — the same choices the
// connectors' `explorer.sqlDialect` make. DuckDB has no grammar of its own;
// its parser derives from PostgreSQL's.
const GRAMMAR = {
  postgres: 'PostgreSQL',
  redshift: 'Redshift',
  duckdb: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  mssql: 'TransactSQL',
  snowflake: 'Snowflake',
  bigquery: 'BigQuery',
  sqlite: 'SQLite',
};

/*
 * How each database reads quotes and comments. Each entry is a list of
 * readings; all of them must pass. Options:
 *   nested      block comments nest
 *   backslash   \ escapes inside '…' (and "…" where that is a string)
 *   dquoteStr   "…" is a string literal, not an identifier
 *   dollar      $$…$$ / $tag$…$tag$ is a string
 *   eStrings    E'…' strings take backslash escapes (PostgreSQL family)
 *   brackets    […] is a quoted identifier
 *   hash        # starts a line comment
 *   slashSlash  // starts a line comment (Snowflake)
 *   mysqlDash   -- starts a comment only when followed by whitespace
 *   bang        /*! … *\/ is executed, so its content is code
 *   triple      '''…''' and """…""" strings (BigQuery)
 */
// PostgreSQL reads '\' as a whole string unless standard_conforming_strings is
// off, and nests block comments where its offshoots may not: scan each way.
const PG = { dollar: true, eStrings: true };
const PG_READINGS = [
  { ...PG, nested: true }, { ...PG, nested: false }, { ...PG, nested: true, backslash: true },
];
// MySQL takes backslash escapes unless NO_BACKSLASH_ESCAPES is set.
const MY = { dquoteStr: true, hash: true, mysqlDash: true, bang: true };
const READINGS = {
  postgres: PG_READINGS,
  redshift: PG_READINGS,
  duckdb: PG_READINGS,
  mysql: [{ ...MY, backslash: true }, { ...MY, backslash: false }],
  mariadb: [{ ...MY, backslash: true }, { ...MY, backslash: false }],
  mssql: [{ brackets: true, nested: true }, { brackets: true, nested: false }],
  snowflake: [{ dollar: true, slashSlash: true, backslash: true }, { dollar: true, slashSlash: true, backslash: false }],
  bigquery: [{ backslash: true, dquoteStr: true, hash: true, triple: true }],
  sqlite: [{ brackets: true }],
};
// Unknown SQL store: scan every reading we know; all must pass.
const ALL_READINGS = Object.values(READINGS).flat();

// A statement must open with one of these.
const READ_VERBS = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'FROM']);
// …or, on DuckDB / SQLite, be one of these catalog PRAGMAs (others can change settings).
const READ_PRAGMAS = new Set([
  'TABLE_INFO', 'SHOW_TABLES', 'SHOW_TABLES_EXPANDED', 'DATABASE_LIST', 'DATABASE_SIZE', 'STORAGE_INFO',
  'VERSION', 'INDEX_LIST', 'INDEX_INFO', 'FOREIGN_KEY_LIST', 'TABLE_LIST', 'SHOW',
]);

// Never allowed anywhere in a statement, outside strings and comments.
const WRITE_WORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'INTO', 'TRUNCATE', 'DROP', 'ALTER', 'CREATE',
  'GRANT', 'REVOKE', 'EXEC', 'EXECUTE',
]);
// T-SQL runs several statements in one batch with no semicolon between them,
// so its other statement verbs must not appear mid-text either.
const TSQL_BATCH_WORDS = new Set(['SHUTDOWN', 'KILL', 'DBCC', 'BACKUP', 'RESTORE', 'DENY', 'SET', 'USE', 'DECLARE', 'BULK']);

// Functions that change something even inside a SELECT, or run a SQL string
// the scan cannot see into.
const SIDE_EFFECT_FUNCTIONS = new Set([
  // PostgreSQL
  'NEXTVAL', 'SETVAL', 'SET_CONFIG', 'PG_TERMINATE_BACKEND', 'PG_CANCEL_BACKEND', 'PG_RELOAD_CONF',
  'PG_ROTATE_LOGFILE', 'PG_PROMOTE', 'PG_FILE_WRITE', 'LO_IMPORT', 'LO_EXPORT', 'LO_UNLINK', 'LO_CREATE',
  'LO_FROM_BYTEA', 'LO_PUT', 'DBLINK', 'DBLINK_EXEC', 'DBLINK_SEND_QUERY', 'QUERY_TO_XML',
  'QUERY_TO_XML_AND_XMLSCHEMA', 'CURSOR_TO_XML', 'TABLE_TO_XML',
  // MySQL user-defined escapes seen in the wild
  'SYS_EXEC', 'SYS_EVAL',
  // DuckDB: runs a SQL string
  'QUERY',
  // SQL Server: reach another server, where the text is not ours to check
  'OPENQUERY', 'OPENROWSET', 'OPENDATASOURCE',
]);

// AST node types that write, wherever they sit in node-sql-parser's tree.
const WRITE_NODE_TYPES = new Set([
  'insert', 'update', 'delete', 'replace', 'create', 'drop', 'alter', 'truncate', 'merge',
  'grant', 'revoke', 'exec', 'execute', 'call', 'lock', 'rename', 'load_data',
]);

const ok = () => ({ readOnly: true, reason: '' });
const no = (reason) => ({ readOnly: false, reason });

// ── Lexing ──────────────────────────────────────────────────────────────────

/**
 * Turn SQL text into words and punctuation, the way one reading of one
 * database sees it. Strings, quoted identifiers and comments become a single
 * placeholder (or nothing). Returns { tokens } or { error }.
 */
function lex(text, o) {
  const src = String(text);
  const tokens = [];
  let i = 0;
  const n = src.length;

  const skipQuoted = (quote, { backslash = false } = {}) => {
    // i sits on the opening quote
    i += quote.length;
    while (i < n) {
      if (backslash && src[i] === '\\') { i += 2; continue; }
      if (src.startsWith(quote, i)) {
        // A doubled single-char quote escapes itself.
        if (quote.length === 1 && src[i + 1] === quote) { i += 2; continue; }
        i += quote.length;
        return true;
      }
      i += 1;
    }
    return false;
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (/\s/.test(ch)) { i += 1; continue; }

    // Line comments
    if (ch === '-' && next === '-') {
      if (!o.mysqlDash || i + 2 >= n || /\s/.test(src[i + 2])) {
        const nl = src.indexOf('\n', i);
        i = nl === -1 ? n : nl + 1;
        continue;
      }
      // MySQL: "--1" is minus minus one, not a comment.
      tokens.push('-'); i += 1; continue;
    }
    if ((o.hash && ch === '#') || (o.slashSlash && ch === '/' && next === '/')) {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
      continue;
    }

    // Block comments
    if (ch === '/' && next === '*') {
      if (o.bang && src[i + 2] === '!') {
        // Executed by MySQL: read its content as code. Skip "/*!" and an
        // optional version number; the closing "*/" is skipped below.
        i += 3;
        while (i < n && /\d/.test(src[i])) i += 1;
        continue;
      }
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (o.nested && src[i] === '/' && src[i + 1] === '*') { depth += 1; i += 2; continue; }
        if (src[i] === '*' && src[i + 1] === '/') { depth -= 1; i += 2; continue; }
        i += 1;
      }
      if (depth > 0) return { error: 'it has a block comment that is never closed' };
      continue;
    }
    if (o.bang && ch === '*' && next === '/') { i += 2; continue; } // end of a /*! … */ section

    // Dollar-quoted string: $$…$$ or $tag$…$tag$ (not $1 parameters)
    if (o.dollar && ch === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i));
      if (tag) {
        const close = src.indexOf(tag[0], i + tag[0].length);
        if (close === -1) return { error: 'it has a $$ string that is never closed' };
        i = close + tag[0].length;
        tokens.push('<str>');
        continue;
      }
    }

    // String prefixes: E'…' (PostgreSQL), N'…' (SQL Server), r'…'/b'…' (BigQuery), X'…'
    if (/[A-Za-z]/.test(ch) && (next === "'" || (o.dquoteStr && next === '"'))) {
      const p = ch.toUpperCase();
      if (p === 'E' && o.eStrings) {
        i += 1;
        if (!skipQuoted("'", { backslash: true })) return { error: 'it has a string that is never closed' };
        tokens.push('<str>');
        continue;
      }
      if (p === 'N' || p === 'X' || p === 'B' || p === 'R') {
        i += 1;
        const raw = p === 'R';
        const q = src[i];
        const triple = o.triple && src.startsWith(q.repeat(3), i) ? q.repeat(3) : q;
        if (!skipQuoted(triple, { backslash: o.backslash && !raw })) return { error: 'it has a string that is never closed' };
        tokens.push('<str>');
        continue;
      }
    }

    // Strings and quoted identifiers
    if (ch === "'" || (ch === '"' && o.dquoteStr)) {
      const q = o.triple && src.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      if (!skipQuoted(q, { backslash: !!o.backslash })) return { error: 'it has a string that is never closed' };
      tokens.push('<str>');
      continue;
    }
    if (ch === '"' || ch === '`') {
      if (!skipQuoted(ch)) return { error: 'it has a quoted name that is never closed' };
      tokens.push('<ident>');
      continue;
    }
    if (o.brackets && ch === '[') {
      i += 1;
      let closed = false;
      while (i < n) {
        if (src[i] === ']') {
          if (src[i + 1] === ']') { i += 2; continue; }
          i += 1; closed = true; break;
        }
        i += 1;
      }
      if (!closed) return { error: 'it has a [name] that is never closed' };
      tokens.push('<ident>');
      continue;
    }

    // Words (identifiers and keywords). `$` is part of a word (Snowflake's
    // SYSTEM$…, PostgreSQL's $1 parameters).
    if (/[A-Za-z_$@\u0080-￿]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$@\u0080-￿]/.test(src[j])) j += 1;
      tokens.push(src.slice(i, j).toUpperCase());
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9.eE_]/.test(src[j])) j += 1;
      tokens.push('<num>');
      i = j;
      continue;
    }

    tokens.push(ch);
    i += 1;
  }
  return { tokens };
}

/** Split tokens into statements on `;`. Empty statements are dropped. */
function statementsOf(tokens) {
  const out = [];
  let cur = [];
  for (const t of tokens) {
    if (t === ';') { if (cur.length) out.push(cur); cur = []; } else cur.push(t);
  }
  if (cur.length) out.push(cur);
  return out;
}

const isWord = (t) => /^[A-Z_$@\u0080-￿][A-Z0-9_$@\u0080-￿]*$/.test(t);

/** Check one reading's tokens. */
function scanTokens(tokens, dbType) {
  const statements = statementsOf(tokens);
  if (!statements.length) return no('the query is empty');
  const tsql = dbType === 'mssql';

  for (const st of statements) {
    // The first word, past any opening brackets: "(SELECT …) UNION (SELECT …)".
    const first = st.find((t) => t !== '(');
    if (first === 'PRAGMA' && (dbType === 'duckdb' || dbType === 'sqlite')) {
      const name = st[1];
      if (!READ_PRAGMAS.has(name) || st.includes('=')) return no(`PRAGMA ${name || ''} can change settings; only catalog PRAGMAs (table_info, show_tables…) are read-only`);
      continue;
    }
    if (!READ_VERBS.has(first)) {
      return no(`a statement starts with ${first ? `"${first}"` : 'nothing readable'} — only SELECT, WITH, VALUES, SHOW, DESCRIBE and EXPLAIN are read-only`);
    }
    if (first === 'EXPLAIN' && (st.includes('ANALYZE') || st.includes('ANALYSE'))) {
      return no('EXPLAIN ANALYZE runs the statement it explains');
    }
    for (let k = 0; k < st.length; k += 1) {
      const t = st[k];
      if (!isWord(t)) continue;
      // `x.update` / `t.delete` is a column, not the verb.
      if (st[k - 1] === '.') continue;
      if (WRITE_WORDS.has(t)) return no(`it contains ${t}, which writes or runs other code`);
      if (tsql && TSQL_BATCH_WORDS.has(t)) return no(`it contains ${t}, which SQL Server runs as a separate statement`);
      if (st[k + 1] === '(') {
        if (SIDE_EFFECT_FUNCTIONS.has(t)) return no(`it calls ${t.toLowerCase()}(), which changes data or runs other SQL`);
        if (t.startsWith('SYSTEM$')) return no(`it calls ${t}(), a Snowflake system function that can change state`);
      }
      // SELECT … FOR UPDATE / FOR SHARE takes row locks.
      if (t === 'FOR' && ['UPDATE', 'SHARE', 'NO'].includes(st[k + 1])) return no('SELECT … FOR UPDATE locks rows');
    }
  }
  return ok();
}

// ── Parser check ────────────────────────────────────────────────────────────

function findWriteNode(node, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return null;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findWriteNode(item, seen);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node.type === 'string' && WRITE_NODE_TYPES.has(node.type.toLowerCase())) return node.type.toUpperCase();
  // SELECT … INTO table / OUTFILE
  if (node.type === 'select' && node.into && (node.into.expr || node.into.position)) return 'SELECT … INTO';
  for (const key of Object.keys(node)) {
    if (key === 'loc') continue;
    const hit = findWriteNode(node[key], seen);
    if (hit) return hit;
  }
  return null;
}

/** { parsed: false } when the grammar cannot read it, else a verdict. */
function parserVerdict(text, dbType) {
  let ast;
  try {
    ast = sqlParser.astify(text, { database: GRAMMAR[dbType] || 'PostgreSQL' });
  } catch (_) {
    return { parsed: false };
  }
  const list = (Array.isArray(ast) ? ast : [ast]).filter(Boolean);
  for (const st of list) {
    const type = String(st.type || '').toLowerCase();
    if (!['select', 'show', 'desc', 'describe', 'explain'].includes(type)) {
      return { parsed: true, ...no(`it is a ${type.toUpperCase() || 'non-SELECT'} statement`) };
    }
    const write = findWriteNode(st);
    if (write) return { parsed: true, ...no(`it contains ${write}`) };
  }
  return { parsed: true, ...ok() };
}

/** Read-only check for SQL text on one store. */
function checkSql(text, dbType) {
  const sql = String(text || '');
  if (!sql.trim()) return no('the query is empty');
  const readings = READINGS[dbType] || ALL_READINGS;
  for (const reading of readings) {
    const lexed = lex(sql, reading);
    if (lexed.error) return no(lexed.error);
    const verdict = scanTokens(lexed.tokens, dbType);
    if (!verdict.readOnly) return verdict;
  }
  const parsed = parserVerdict(sql, dbType);
  if (parsed.parsed && !parsed.readOnly) return no(parsed.reason);
  return { ...ok(), checkedBy: parsed.parsed ? 'parser+scan' : 'scan' };
}

// ── Document, vector and API stores ─────────────────────────────────────────

const MONGO_READ_OPS = new Set([
  'find', 'count', 'countDocuments', 'estimatedDocumentCount', 'distinct', 'aggregate',
  'listCollections', 'listIndexes', 'dbStats',
]);
const VECTOR_READ_OPS = new Set(['count', 'list', 'query', 'queryVectors', 'search', 'fetch', 'describe']);
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Any $out / $merge stage, however deep ($facet, $lookup.pipeline, $unionWith…). */
function findMongoWriteStage(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  for (const [k, v] of Object.entries(value)) {
    if (k === '$out' || k === '$merge') return k;
    const hit = findMongoWriteStage(v, seen);
    if (hit) return hit;
  }
  return null;
}

function asObject(query) {
  if (query && typeof query === 'object' && !Array.isArray(query)) return { value: query };
  if (typeof query === 'string') {
    try {
      const v = JSON.parse(query);
      if (v && typeof v === 'object' && !Array.isArray(v)) return { value: v };
    } catch (_) { /* fall through */ }
  }
  return { error: true };
}

function checkMongo(query) {
  const parsed = asObject(query);
  if (parsed.error) {
    return no('a MongoDB query is a JSON object, e.g. {"collection":"orders","filter":{}} — not shell syntax like db.orders.find()');
  }
  // The connector also accepts the query wrapped as { query: {…} } or { query: "{…}" }.
  let q = parsed.value;
  if (q.query && typeof q.query === 'object') q = q.query;
  else if (typeof q.query === 'string') {
    const inner = asObject(q.query);
    if (inner.error) return no('a MongoDB query is a JSON object, e.g. {"collection":"orders","filter":{}}');
    q = inner.value;
  }
  const op = q.operation || 'find';
  if (!MONGO_READ_OPS.has(op)) return no(`MongoDB "${op}" is not a read; reads are ${[...MONGO_READ_OPS].join(', ')}`);
  const stage = findMongoWriteStage(q);
  if (stage) return no(`${stage} writes the result to a collection`);
  return ok();
}

function checkVector(query) {
  const parsed = asObject(query);
  if (parsed.error) return no('a vector-store query is a JSON object with an "operation"');
  const op = parsed.value.operation;
  if (!VECTOR_READ_OPS.has(op)) return no(`"${op || '(none)'}" is not a read; reads are ${[...VECTOR_READ_OPS].join(', ')}`);
  return ok();
}

function checkApi(query) {
  const parsed = asObject(query);
  if (parsed.error) return no('an API query is a JSON object like {"method":"GET","url":"…"}');
  const method = String(parsed.value.method || 'GET').toUpperCase();
  if (!READ_METHODS.has(method)) return no(`HTTP ${method} can change data; only GET, HEAD and OPTIONS are read-only`);
  return ok();
}

/**
 * The verdict for one query on one store.
 *
 * @param {object} args
 * @param {string|null} args.dbType   the connection's dbType
 * @param {string|object} args.query
 * @returns {{ readOnly: boolean, reason: string }}
 */
function checkReadOnly({ dbType, query }) {
  const type = String(dbType || '').toLowerCase();
  if (type === 'mongodb') return checkMongo(query);
  if (type === 'lancedb' || type === 'pinecone') return checkVector(query);
  if (type === 'rest-api') return checkApi(query);
  if (typeof query === 'string') return checkSql(query, type);
  if (query && typeof query === 'object') {
    // { query: "SELECT …" } / { sql: "…" } wrap SQL; otherwise judge the object.
    const inner = typeof query.query === 'string' ? query.query : (typeof query.sql === 'string' ? query.sql : null);
    if (inner != null) return checkSql(inner, type);
    if (query.operation) {
      return VECTOR_READ_OPS.has(query.operation) || MONGO_READ_OPS.has(query.operation)
        ? ok() : no(`"${query.operation}" is not a read operation`);
    }
    if (query.method || query.url) return checkApi(query);
  }
  return no('the query could not be read');
}

module.exports = { checkReadOnly, _test: { lex, scanTokens, parserVerdict, checkSql } };
