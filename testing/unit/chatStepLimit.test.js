/**
 * The step budget: the assistant is told when it is near the cap, and the last
 * step ends on what was found — never on "Reached the step limit" with the
 * evidence thrown away (a tester found the right records, kept searching other
 * files, and lost them to the limit).
 *
 *   node --test testing/unit/chatStepLimit.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

const { runStep } = require('../../public/chat/chatAssistant');
const { buildPrompt, stepBudgetNote, MAX_STEPS_PER_QUESTION } = require('../../public/chat/prompts');
const conversation = require('../../public/messaging/conversation');

// A nedb-shaped store with nothing in it — enough for the workspace snapshot.
const emptyDb = () => {
  const cursor = { sort: () => cursor, limit: () => cursor, then: (f, r) => Promise.resolve([]).then(f, r) };
  return { findAsync: () => cursor };
};

// A provider that always asks for another lookup, recording what it was sent.
function stubHelpers(reply) {
  const calls = [];
  return {
    calls,
    helpers: {
      connections: [],
      aiSupportsTools: () => true,
      callAI: async () => { throw new Error('text path not expected'); },
      callAITools: async (req) => { calls.push(req); return reply; },
      runQuery: async () => [{ id: 1 }],
    },
  };
}

const lookup = {
  text: 'Checking the CRM export too.',
  toolCalls: [{ id: 'c1', tool: 'run_query', args: { connection: 'crm', query: 'SELECT * FROM leads' } }],
};

// One earlier step that found the answer: two webhook rows from the log.
const foundSoFar = [{
  index: 1,
  thought: 'Reading the webhook log.',
  actions: [{
    id: 'a1', tool: 'run_query', ok: true,
    args: { connection: 'webhook_log', query: "SELECT * FROM events WHERE status = 409" },
    result: { rowCount: 2, rows: [{ inquiry: 'INQ-7', crm_id: 'CRM-31' }, { inquiry: 'INQ-9', crm_id: null }] },
  }],
}];

const base = { message: 'Which inquiries got a 409?', getDb: emptyDb, provider: 'openai' };

test('the cap the prompt quotes is the cap the chat-app loop uses', () => {
  assert.strictEqual(conversation.MAX_STEPS, MAX_STEPS_PER_QUESTION);
  const text = buildPrompt('main', { docIndex: [], readme: '', snapshot: '{}', systemContext: '', maxActions: 5 }).text;
  assert.match(text, /# When to stop looking and answer/);
  assert.match(text, new RegExp(`at most ${MAX_STEPS_PER_QUESTION} turns`));
});

test('budget notes appear only for the last two turns', () => {
  assert.strictEqual(stepBudgetNote(3, true), null);
  assert.match(stepBudgetNote(2, true), /Two turns left/);
  assert.match(stepBudgetNote(1, true), /LAST turn/);
  assert.match(stepBudgetNote(1, false), /finalAnswer/);
});

test('mid-loop steps send no budget note and run the lookup', async () => {
  const s = stubHelpers(lookup);
  const res = await runStep({ ...base, scratchpad: foundSoFar, helpers: s.helpers, step: 2, maxSteps: 8 });
  assert.strictEqual(res.done, false);
  assert.ok(!s.calls[0].turns.some((t) => /\[runtime\]/.test(t.text || '')));
  assert.deepStrictEqual(res.actions.map((a) => a.tool), ['run_query'], 'the requested lookup was attempted');
});

test('two steps from the end the model is told to wrap up', async () => {
  const s = stubHelpers(lookup);
  await runStep({ ...base, scratchpad: foundSoFar, helpers: s.helpers, step: 7, maxSteps: 8 });
  const last = s.calls[0].turns[s.calls[0].turns.length - 1];
  assert.strictEqual(last.role, 'user');
  assert.match(last.text, /Two turns left/);
});

test('on the last step, more lookups are not run and the answer shows what was found', async () => {
  const s = stubHelpers(lookup);
  const res = await runStep({ ...base, scratchpad: foundSoFar, helpers: s.helpers, step: 8, maxSteps: 8 });
  assert.match(s.calls[0].turns[s.calls[0].turns.length - 1].text, /LAST turn/);
  assert.deepStrictEqual(res.actions, [], 'the extra lookup was not attempted');
  assert.strictEqual(res.done, true);
  assert.strictEqual(res.stepLimitReached, true);
  assert.match(res.finalAnswer, /What I checked/);
  assert.match(res.finalAnswer, /webhook_log/);
  assert.strictEqual(res.visuals.length, 1);
  assert.deepStrictEqual(res.visuals[0].data.map((r) => r.inquiry), ['INQ-7', 'INQ-9']);
});

test('on the last step a real answer is kept, even if lookups were batched with it', async () => {
  const s = stubHelpers({
    text: '',
    toolCalls: [
      ...lookup.toolCalls,
      { id: 'f1', tool: 'final_answer', args: { answer: 'INQ-7 was created as CRM-31; INQ-9 still needs a CRM check.' } },
    ],
  });
  const res = await runStep({ ...base, scratchpad: foundSoFar, helpers: s.helpers, step: 8, maxSteps: 8 });
  assert.strictEqual(res.done, true);
  assert.ok(!res.stepLimitReached);
  assert.match(res.finalAnswer, /CRM-31/);
  assert.deepStrictEqual(res.actions, []);
});

test('callers that send no step keep the old behaviour', async () => {
  const s = stubHelpers(lookup);
  const res = await runStep({ ...base, scratchpad: foundSoFar, helpers: s.helpers });
  assert.strictEqual(res.done, false);
  assert.deepStrictEqual(res.actions.map((a) => a.tool), ['run_query']);
});
