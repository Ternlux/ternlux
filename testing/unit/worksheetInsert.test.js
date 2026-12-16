/**
 * insert_into_worksheet: offered to the main agent only while the Data
 * Explorer is open on the focused connection, and it only hands the code back
 * (the chat panel puts it into the worksheet).
 *
 *   node --test testing/unit/worksheetInsert.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { toolsForTurn } = require('../../public/chat/toolSchemas');
const { _runMainTool: runMainTool } = require('../../public/chat/chatAssistant');

const names = (tools) => tools.map((t) => t.name);
const open = { kind: 'connection', id: 'c1', name: 'Demo Postgres', explorerOpen: true, explorerLanguage: 'sql' };

test('offered only while the explorer is open, and never to the workflow agent', () => {
  assert.ok(!names(toolsForTurn('main')).includes('insert_into_worksheet'));
  assert.ok(names(toolsForTurn('main', null, false, { explorerOpen: true })).includes('insert_into_worksheet'));
  assert.ok(!names(toolsForTurn('workflow', null, false, { explorerOpen: true })).includes('insert_into_worksheet'));
});

test('hands the code back for the worksheet, without fences', async () => {
  const out = await runMainTool('insert_into_worksheet', { code: '```sql\nSELECT 1;\n```' }, { activeContext: open });
  assert.deepStrictEqual(out.__worksheetInsert, {
    connectionId: 'c1', connectionName: 'Demo Postgres', language: 'sql', code: 'SELECT 1;',
  });
});

test('refused when the explorer is not open, or with no code', async () => {
  await assert.rejects(
    runMainTool('insert_into_worksheet', { code: 'SELECT 1' }, { activeContext: { ...open, explorerOpen: false } }),
    /Data Explorer is not open/,
  );
  await assert.rejects(runMainTool('insert_into_worksheet', { code: 'SELECT 1' }, { activeContext: null }), /not open/);
  await assert.rejects(runMainTool('insert_into_worksheet', { code: '   ' }, { activeContext: open }), /code is required/);
});

test('a text-mode reply with one bracket too many or too few still parses', () => {
  const { _parseModelJson: parse } = require('../../public/chat/chatAssistant');
  // Qwen's real reply: an extra "}" after a nested MongoDB query object.
  const extra = '{"thought":"x","actions":[{"tool":"insert_into_worksheet","args":{"code":"db.p.find({}).sort({ price: -1 })"}},'
    + '{"tool":"run_query","args":{"query":{"sort":{"price":-1},"limit":3}}}}]}';
  const r = parse(extra);
  assert.strictEqual(r.actions.length, 2);
  assert.strictEqual(r.actions[0].args.code, 'db.p.find({}).sort({ price: -1 })');
  assert.strictEqual(r.actions[1].args.query.limit, 3);
  assert.deepStrictEqual(parse('{"a":[1,2'), { a: [1, 2] });
  assert.deepStrictEqual(parse('Sure: {"a":"}{]"} done'), { a: '}{]' });
  assert.throws(() => parse('no json here'), /non-JSON/);
});
