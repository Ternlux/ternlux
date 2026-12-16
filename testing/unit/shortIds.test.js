// Short ids (c1, w1…) that stand in for connection and workflow ids in the chat
// prompt, and are swapped back for the real ids in tool calls.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const shortIds = require('../../public/chat/shortIds');

const UUID = '986b9a26-4066-442a-bb7b-441c4d84c347';

test('hands out c/w numbers per kind, the same one each time', () => {
  shortIds._reset();
  assert.strictEqual(shortIds.shortId('connection', UUID), 'c1');
  assert.strictEqual(shortIds.shortId('workflow', 'wf-1'), 'w1');
  assert.strictEqual(shortIds.shortId('workflow', 'wf-2'), 'w2');
  assert.strictEqual(shortIds.shortId('connection', UUID), 'c1');
  assert.strictEqual(shortIds.shortId('workflow', null), null);
});

test('resolveArgs swaps short ids only under id-carrying keys, at any depth', () => {
  shortIds._reset();
  shortIds.shortId('connection', UUID);
  shortIds.shortId('workflow', 'wf-1');
  const out = shortIds.resolveArgs({
    connection: 'c1', table: 'c1', query: 'SELECT * FROM w1',
    workflowId: ' W1 ', id: 'w1', source: { connection: 'c1', table: 'orders' },
    nodeIds: ['w1'], unknown: 'c99',
  });
  assert.deepStrictEqual(out, {
    connection: UUID, table: 'c1', query: 'SELECT * FROM w1',
    workflowId: 'wf-1', id: 'wf-1', source: { connection: UUID, table: 'orders' },
    nodeIds: ['w1'], unknown: 'c99',
  });
  // Unknown short ids and real ids pass through untouched.
  assert.deepStrictEqual(shortIds.resolveArgs({ connection: 'c99', id: UUID }), { connection: 'c99', id: UUID });
});

test('saved ids survive a restart and are never reused', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shortids-')), 'ids.json');
  shortIds._reset(file);
  shortIds.shortId('workflow', 'wf-a');
  shortIds.shortId('workflow', 'wf-b');
  shortIds.save();

  shortIds._reset(file); // "restart"
  assert.strictEqual(shortIds.resolve('w2'), 'wf-b');
  assert.strictEqual(shortIds.shortId('workflow', 'wf-a'), 'w1');
  assert.strictEqual(shortIds.shortId('workflow', 'wf-c'), 'w3');
});
