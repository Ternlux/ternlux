/**
 * "Notify me when it finishes": a Telegram / Slack message to the paired users
 * when a run of an opted-in workflow ends.
 *
 *   node --test testing/unit/runNotifications.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

const { createRunNotifier, formatRunMessage } = require('../../public/messaging/runNotifications');

// nedb-shaped stores holding one workflow and its executions.
function dbWith(workflow, executions) {
  return (name) => ({
    findOneAsync: async (q) => {
      if (name === 'workflows') {
        const ids = (q.$or || []).map((c) => c.id || c._id);
        return ids.includes(workflow.id) ? workflow : null;
      }
      return executions.find((e) => e.executionId === q.executionId) || null;
    },
  });
}

const channel = () => {
  const sent = [];
  return { sent, notifyUsers: async (text) => { sent.push(text); return 1; } };
};

const runs = [
  { executionId: 'e-ok', status: 'completed', duration: 12400, results: { summary: 'Successfully executed 5 nodes' } },
  { executionId: 'e-bad', status: 'failed', duration: 3000, error: { message: 'Local join failed: no such table' }, trigger: { type: 'cron' } },
  { executionId: 'e-stop', status: 'cancelled', duration: 90000, results: { summary: 'Stopped by the user after 2 of 5 nodes.' } },
];

test('the message says what happened, how long it took, and why it failed', () => {
  assert.strictEqual(
    formatRunMessage({ workflowName: 'Weekly report', status: 'completed', duration: 12400, summary: 'Successfully executed 5 nodes' }),
    '✅ Workflow "Weekly report" finished in 12s.\nSuccessfully executed 5 nodes',
  );
  const failed = formatRunMessage({ workflowName: 'W', status: 'failed', duration: 61000, errorMessage: 'boom', trigger: 'schedule' });
  assert.match(failed, /^❌ Workflow "W" failed in 1m 1s\.\nboom\nStarted by: schedule$/);
  assert.match(formatRunMessage({ workflowName: 'W', status: 'cancelled', duration: 5000 }), /was stopped in 5s/);
});

test('nothing is sent unless the workflow opted in', async () => {
  const tg = channel();
  const n = createRunNotifier({ getDb: dbWith({ id: 'wf1', name: 'W' }, runs), channels: { telegram: tg } });
  assert.deepStrictEqual(await n.notify('wf1', 'e-ok'), { sent: 0, skipped: 'off' });
  assert.strictEqual(tg.sent.length, 0);
});

test('every run goes to every chat app the workflow allows', async () => {
  const tg = channel();
  const sl = channel();
  const wf = { id: 'wf1', name: 'Weekly report', notifyOnFinish: { enabled: true, when: 'always', channels: { slack: false } } };
  const n = createRunNotifier({ getDb: dbWith(wf, runs), channels: { telegram: tg, slack: sl } });
  assert.strictEqual((await n.notify('wf1', 'e-ok')).sent, 1);
  assert.match(tg.sent[0], /Weekly report" finished in 12s/);
  assert.strictEqual(sl.sent.length, 0, 'Slack switched off for this workflow');
  await n.notify('wf1', 'e-bad');
  assert.match(tg.sent[1], /failed[\s\S]*no such table[\s\S]*Started by: schedule/);
});

test('"only when it fails" skips successful and stopped runs', async () => {
  const tg = channel();
  const wf = { id: 'wf1', name: 'W', notifyOnFinish: { enabled: true, when: 'failures' } };
  const n = createRunNotifier({ getDb: dbWith(wf, runs), channels: { telegram: tg } });
  await n.notify('wf1', 'e-ok');
  await n.notify('wf1', 'e-stop');
  await n.notify('wf1', 'e-bad');
  assert.strictEqual(tg.sent.length, 1);
  assert.match(tg.sent[0], /^❌/);
});

test('a chat app that errors never breaks the run, and the others still send', async () => {
  const sl = channel();
  const wf = { id: 'wf1', name: 'W', notifyOnFinish: { enabled: true } };
  const broken = { notifyUsers: async () => { throw new Error('Telegram rejected the token'); } };
  const n = createRunNotifier({ getDb: dbWith(wf, runs), channels: { telegram: broken, slack: sl }, log: { warn: () => {} } });
  const res = await n.notify('wf1', 'e-ok');
  assert.strictEqual(res.sent, 1);
  assert.match(res.errors[0], /telegram: Telegram rejected the token/);
});
