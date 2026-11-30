/**
 * run_query's read-only check, decided by rules instead of an AI model.
 *
 *   node --test testing/unit/readOnlyQuery.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

const { checkReadOnly } = require('../../public/chat/readOnlyQuery');

const allowed = (dbType, query) => {
  const v = checkReadOnly({ dbType, query });
  assert.ok(v.readOnly, `expected READ-ONLY on ${dbType}: ${typeof query === 'string' ? query : JSON.stringify(query)}\n  → refused: ${v.reason}`);
};
const refused = (dbType, query, why) => {
  const v = checkReadOnly({ dbType, query });
  assert.ok(!v.readOnly, `expected REFUSED on ${dbType}: ${typeof query === 'string' ? query : JSON.stringify(query)}`);
  assert.ok(v.reason, 'a refusal says why');
  if (why) assert.match(v.reason, why);
};

const SQL_STORES = ['postgres', 'redshift', 'duckdb', 'mysql', 'mariadb', 'mssql', 'snowflake', 'bigquery', 'sqlite'];

test('plain reads pass on every SQL store', () => {
  for (const db of SQL_STORES) {
    allowed(db, 'SELECT 1');
    allowed(db, 'select id, name from customers where id > 10 order by name desc limit 5');
    allowed(db, 'SELECT COUNT(*) AS n FROM orders WHERE status = \'paid\'');
    allowed(db, 'SELECT a.id, b.total FROM a JOIN b ON a.id = b.a_id GROUP BY a.id, b.total HAVING SUM(b.total) > 0');
    allowed(db, 'SELECT * FROM t1 UNION ALL SELECT * FROM t2');
    allowed(db, '(SELECT id FROM t1) UNION (SELECT id FROM t2)');
    allowed(db, 'SELECT CASE WHEN x > 1 THEN \'big\' ELSE \'small\' END FROM t');
    allowed(db, 'SELECT id FROM t WHERE id IN (SELECT id FROM u WHERE EXISTS (SELECT 1 FROM v))');
    allowed(db, 'SELECT ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) FROM t');
    allowed(db, 'SELECT REPLACE(name, \'a\', \'b\') FROM t'); // replace() the function is fine
    allowed(db, 'SELECT 1;'); // trailing semicolon
    allowed(db, 'SELECT 1; SELECT 2'); // several reads
  }
});

test('CTEs: read CTEs pass, data-modifying CTEs are refused', () => {
  for (const db of SQL_STORES) {
    allowed(db, 'WITH x AS (SELECT id FROM t) SELECT * FROM x');
    allowed(db, 'WITH a AS (SELECT 1 AS n), b AS (SELECT n + 1 AS n FROM a) SELECT * FROM b');
    allowed(db, 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT * FROM r');
  }
  refused('postgres', 'WITH d AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM d', /DELETE/);
  refused('postgres', 'WITH u AS (UPDATE t SET x = 1 RETURNING id) SELECT count(*) FROM u', /UPDATE/);
  refused('postgres', 'WITH i AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM i', /INSERT|INTO/);
});

test('comments: hidden text is ignored, executed text is not', () => {
  for (const db of SQL_STORES) {
    allowed(db, '-- delete old rows? no, just count them\nSELECT COUNT(*) FROM t');
    allowed(db, '/* UPDATE: this query only reads */ SELECT 1');
    allowed(db, 'SELECT 1 -- ; DROP TABLE t');
    allowed(db, 'SELECT /* drop */ id FROM t /* insert */');
    refused(db, 'SELECT 1; -- harmless\nDROP TABLE t', /DROP/);
    refused(db, '/* note */ DELETE FROM t', /DELETE/);
  }
  // A block comment that is never closed hides everything after it: refused.
  refused('postgres', 'SELECT 1 /* DROP TABLE t', /never closed/);
  // PostgreSQL nests block comments; a non-nesting reader would see the DROP
  // as code. Either way it is refused, never let through.
  refused('postgres', 'SELECT 1 /* /* */ ; DROP TABLE t; /* */');
  refused('duckdb', 'SELECT 1 /* /* */ ; DROP TABLE t; /* */');
  // MySQL runs /*! … */ — it is code there.
  refused('mysql', 'SELECT 1 /*! ; DROP TABLE t */', /DROP/);
  refused('mysql', 'SELECT 1 /*!50000 , (DELETE FROM t) */', /DELETE/);
  // MySQL: "--" is a comment only when followed by a space; "--1" is code.
  refused('mysql', 'SELECT 1--1;DROP TABLE t', /DROP/);
  allowed('mysql', 'SELECT 1--1');
  // MySQL / BigQuery: # comments.
  allowed('mysql', 'SELECT 1 # ; DROP TABLE t');
  allowed('bigquery', 'SELECT 1 # ; DROP TABLE t');
  // Snowflake: // comments.
  allowed('snowflake', 'SELECT 1 // ; DROP TABLE t');
});

test('strings and quoted names never count as keywords', () => {
  for (const db of SQL_STORES) {
    allowed(db, 'SELECT \'DROP TABLE users; DELETE FROM x\' AS note');
    allowed(db, 'SELECT \'it\'\'s; INSERT\' AS s');
  }
  allowed('postgres', 'SELECT "delete", "update" FROM "insert"');
  allowed('mysql', 'SELECT `delete`, `drop` FROM `create`');
  allowed('mssql', 'SELECT [delete], [update] FROM [insert]');
  allowed('sqlite', 'SELECT [delete] FROM t');
  allowed('bigquery', 'SELECT """ DROP TABLE t; """ AS s, \'\'\'DELETE\'\'\' AS t');
  allowed('postgres', 'SELECT $$ DROP TABLE t; $$ AS body');
  allowed('postgres', 'SELECT $fn$ DELETE FROM t $fn$');
  allowed('snowflake', 'SELECT $$ DROP TABLE t $$');
  allowed('postgres', 'SELECT E\'it\\\'s; DROP\' AS s');
  allowed('mssql', 'SELECT N\'DROP TABLE t\'');
  // Columns that share a name with a verb, qualified by their table.
  allowed('postgres', 'SELECT t.update, t.delete FROM t');
  // Words that only CONTAIN a verb are ordinary names.
  allowed('postgres', 'SELECT updated_at, deleted, created_by, insert_count FROM audit');
});

test('backslash escapes: every reading is checked, so a quote trick cannot hide a write', () => {
  // On PostgreSQL 'a\' is a complete string, so the DROP is real code.
  refused('postgres', 'SELECT \'a\\\'; DROP TABLE t; --\'', /DROP/);
  // On MySQL \' escapes — but with NO_BACKSLASH_ESCAPES it does not, so this is refused there too.
  refused('mysql', 'SELECT \'a\\\'; DROP TABLE t; -- \'', /DROP/);
  refused('snowflake', 'SELECT \'a\\\'; DROP TABLE t; --\'', /DROP/);
  // An unclosed string hides the rest: refused.
  refused('postgres', 'SELECT \'abc', /never closed/);
});

test('writes and other statements are refused on every SQL store', () => {
  const writes = [
    'INSERT INTO t VALUES (1)',
    'UPDATE t SET x = 1',
    'DELETE FROM t',
    'DROP TABLE t',
    'TRUNCATE TABLE t',
    'CREATE TABLE t (id int)',
    'ALTER TABLE t ADD COLUMN y int',
    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET x = 1',
    'GRANT SELECT ON t TO bob',
    'REVOKE SELECT ON t FROM bob',
    'SELECT * INTO new_table FROM t',
    'CALL do_something()',
    'COPY t TO \'/tmp/out.csv\'',
    'SET search_path = x',
    'BEGIN',
    'VACUUM',
    'ANALYZE t',
    'LOCK TABLE t',
    'COMMENT ON TABLE t IS \'x\'',
  ];
  for (const db of SQL_STORES) {
    for (const q of writes) refused(db, q);
    refused(db, 'SELECT 1; DELETE FROM t'); // stacked
    refused(db, 'select 1; drop table t'); // lower case
    refused(db, '  \n\t DELETE FROM t'); // leading whitespace
    refused(db, ''); // empty
  }
});

test('vendor specifics', () => {
  // MySQL
  refused('mysql', 'SELECT * FROM t INTO OUTFILE \'/tmp/x\'', /INTO/);
  refused('mysql', 'REPLACE INTO t VALUES (1)');
  refused('mysql', 'LOAD DATA INFILE \'x\' INTO TABLE t');
  allowed('mysql', 'SHOW TABLES');
  allowed('mysql', 'DESCRIBE customers');
  allowed('mysql', 'EXPLAIN SELECT * FROM t');
  // PostgreSQL
  refused('postgres', 'EXPLAIN ANALYZE DELETE FROM t'); // runs it
  refused('postgres', 'EXPLAIN (ANALYZE, BUFFERS) SELECT 1', /ANALYZE/);
  allowed('postgres', 'EXPLAIN SELECT * FROM t');
  allowed('postgres', 'TABLE customers');
  refused('postgres', 'SELECT nextval(\'seq\')', /nextval/);
  refused('postgres', 'SELECT pg_terminate_backend(123)', /pg_terminate_backend/);
  refused('postgres', 'SELECT * FROM dblink(\'db\', \'DELETE FROM t\') AS x(a int)', /dblink/);
  refused('postgres', 'SELECT query_to_xml(\'DELETE FROM t RETURNING *\', true, false, \'\')', /query_to_xml/);
  refused('postgres', 'SELECT * FROM t FOR UPDATE');
  refused('postgres', 'DO $$ BEGIN DELETE FROM t; END $$');
  // SQL Server: batches need no semicolon between statements
  refused('mssql', 'SELECT 1 DROP TABLE t', /DROP/);
  refused('mssql', 'SELECT 1 EXEC xp_cmdshell \'dir\'', /EXEC/);
  refused('mssql', 'SELECT 1 SHUTDOWN', /SHUTDOWN/);
  refused('mssql', 'sp_configure \'show advanced options\', 1');
  refused('mssql', 'SELECT * FROM OPENQUERY(linked, \'DELETE FROM t\')', /openquery/);
  allowed('mssql', 'SELECT TOP 10 * FROM dbo.Customers WITH (NOLOCK)');
  // Snowflake
  refused('snowflake', 'SELECT SYSTEM$CANCEL_ALL_QUERIES(1)', /SYSTEM\$/);
  refused('snowflake', 'PUT file:///tmp/x @stage');
  allowed('snowflake', 'SHOW TABLES IN SCHEMA public');
  allowed('snowflake', 'SELECT * FROM t QUALIFY ROW_NUMBER() OVER (PARTITION BY a ORDER BY b) = 1');
  // BigQuery
  allowed('bigquery', 'SELECT * FROM `project.dataset.table` WHERE _PARTITIONDATE = \'2026-01-01\'');
  refused('bigquery', 'EXECUTE IMMEDIATE \'DELETE FROM t\'');
  // DuckDB / SQLite
  allowed('duckdb', 'FROM customers LIMIT 5');
  allowed('duckdb', 'SELECT * FROM read_csv(\'data.csv\')');
  allowed('duckdb', 'PRAGMA table_info(\'customers\')');
  allowed('duckdb', 'PRAGMA show_tables');
  allowed('duckdb', 'SUMMARIZE customers'.replace('SUMMARIZE', 'SELECT * FROM')); // plain read
  refused('duckdb', 'PRAGMA threads = 4', /PRAGMA/);
  refused('duckdb', 'ATTACH \'other.db\'');
  refused('duckdb', 'INSTALL httpfs');
  refused('duckdb', 'SELECT * FROM query(\'DELETE FROM t\')', /query/);
  refused('duckdb', 'COPY (SELECT 1) TO \'out.csv\'');
  allowed('sqlite', 'PRAGMA table_info(customers)');
  refused('sqlite', 'PRAGMA journal_mode = WAL');
});

test('MongoDB: reads by operation, no $out / $merge at any depth', () => {
  allowed('mongodb', { collection: 'orders', filter: { status: 'paid' } });
  allowed('mongodb', '{"collection":"orders","filter":{},"sort":{"createdAt":-1},"limit":5}');
  allowed('mongodb', { collection: 'orders', operation: 'count', filter: {} });
  allowed('mongodb', { collection: 'orders', operation: 'distinct', field: 'status' });
  allowed('mongodb', { collection: 'orders', operation: 'aggregate', pipeline: [{ $group: { _id: '$ip' } }, { $count: 'n' }] });
  allowed('mongodb', { operation: 'listCollections' });
  allowed('mongodb', { query: { collection: 'orders', filter: {} } }); // wrapped
  // A field or value that merely mentions $out is not a stage key.
  allowed('mongodb', { collection: 'orders', filter: { note: '$out' } });

  refused('mongodb', { collection: 'orders', operation: 'aggregate', pipeline: [{ $match: {} }, { $out: 'copy' }] }, /\$out/);
  refused('mongodb', { collection: 'o', operation: 'aggregate', pipeline: [{ $merge: { into: 'x' } }] }, /\$merge/);
  refused('mongodb', { collection: 'o', operation: 'aggregate', pipeline: [{ $facet: { a: [{ $out: 'x' }] } }] }, /\$out/);
  refused('mongodb', { collection: 'o', operation: 'aggregate', pipeline: [{ $lookup: { from: 'u', pipeline: [{ $merge: 'x' }], as: 'j' } }] }, /\$merge/);
  for (const op of ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'replaceOne',
    'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace', 'bulkWrite', 'drop', 'createIndex', 'dropIndex',
    'createCollection', 'renameCollection', 'runCommand']) {
    refused('mongodb', { collection: 'orders', operation: op }, new RegExp(op));
  }
  refused('mongodb', 'db.orders.find({})', /JSON object/);
  refused('mongodb', '[1,2]');
});

test('vector stores and REST APIs', () => {
  allowed('lancedb', { operation: 'count', tableName: 't' });
  allowed('lancedb', '{"operation":"list","tableName":"t","limit":5}');
  allowed('pinecone', { operation: 'fetch', indexName: 'i', ids: ['a'] });
  allowed('pinecone', { operation: 'query', indexName: 'i', vector: [0.1] });
  refused('lancedb', { operation: 'delete', tableName: 't' });
  refused('pinecone', { operation: 'upsert', indexName: 'i' });
  refused('pinecone', { operation: 'update', indexName: 'i' });
  refused('lancedb', 'SELECT 1', /JSON object/);

  allowed('rest-api', { url: 'https://api.example.com/items' });
  allowed('rest-api', { method: 'get', url: 'https://api.example.com/items' });
  allowed('rest-api', { method: 'HEAD', url: 'https://api.example.com/items' });
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) refused('rest-api', { method: m, url: 'https://x' }, new RegExp(m));
});

test('SQL wrapped in an object, and unknown stores', () => {
  allowed('postgres', { query: 'SELECT 1' });
  refused('postgres', { sql: 'DELETE FROM t' });
  // An unknown SQL store is scanned with every reading we know.
  allowed('somethingnew', 'SELECT id FROM t -- comment');
  refused('somethingnew', 'SELECT 1 /*! ; DROP TABLE t */');
  refused(null, { anything: true }, /could not be read/);
});

test('the parser layer (node-sql-parser) refuses writes on its own', () => {
  const { parserVerdict } = require('../../public/chat/readOnlyQuery')._test;
  const cases = [
    ['postgres', 'DELETE FROM t', false],
    ['mysql', 'SELECT * INTO new_t FROM t', false],
    ['mssql', 'UPDATE t SET x = 1', false],
    ['postgres', 'SELECT a FROM t WHERE b IN (SELECT b FROM u)', true],
    ['bigquery', 'SELECT * FROM `p.d.t`', true],
  ];
  for (const [db, sql, readOnly] of cases) {
    const v = parserVerdict(sql, db);
    assert.ok(v.parsed, `${db} grammar parses: ${sql}`);
    assert.strictEqual(v.readOnly, readOnly, `${db}: ${sql} → ${v.reason}`);
  }
});
