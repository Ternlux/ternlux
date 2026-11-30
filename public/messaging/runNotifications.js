/**
 * "Tell me when it finishes" — a message to the user's paired Telegram and/or
 * Slack accounts when a workflow run ends.
 *
 * Opt-in per workflow: the Execution Steps editor saves
 *   workflow.notifyOnFinish = { enabled, when: 'always' | 'failures', channels: { telegram, slack } }
 * and every run — manual, scheduled or file-triggered — calls notify() once it
 * has recorded its final status. Only users already paired with the bot get
 * the message; nothing is sent to anyone new.
 *
 * Never throws and never delays the run: the caller fires it and moves on. A
 * channel that is not set up, switched off or has no paired user is skipped.
 */

const fmtDuration = (ms) => {
  const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

const STATUS_LINE = {
  completed: (name) => `✅ Workflow "${name}" finished`,
  failed: (name) => `❌ Workflow "${name}" failed`,
  cancelled: (name) => `⏹ Workflow "${name}" was stopped`,
};

/** The message for one finished run. Plain text, so both apps show it as-is. */
function formatRunMessage({ workflowName, status, summary, duration, errorMessage, trigger }) {
  const head = (STATUS_LINE[status] || ((n) => `Workflow "${n}" ended (${status})`))(workflowName || 'Untitled');
  const lines = [`${head}${duration != null ? ` in ${fmtDuration(duration)}` : ''}.`];
  if (status === 'failed' && errorMessage) lines.push(String(errorMessage).slice(0, 500));
  else if (summary) lines.push(String(summary).slice(0, 500));
  if (trigger) lines.push(`Started by: ${trigger}`);
  return lines.join('\n');
}

/**
 * @param {object}   deps
 * @param {function} deps.getDb      nedb collections
 * @param {object}   deps.channels   { telegram, slack } — each with notifyUsers(text) → count sent
 * @param {object}   [deps.log]
 */
function createRunNotifier({ getDb, channels = {}, log = console }) {
  /**
   * @param {string} workflowId
   * @param {string} executionId — read for status, summary, duration and error
   * @returns {Promise<{ sent: number, skipped?: string, errors?: string[] }>}
   */
  async function notify(workflowId, executionId) {
    try {
      const wf = await getDb('workflows').findOneAsync({ $or: [{ id: workflowId }, { _id: workflowId }] });
      const pref = wf && wf.notifyOnFinish;
      if (!pref || !pref.enabled) return { sent: 0, skipped: 'off' };
      const run = executionId ? await getDb('executions').findOneAsync({ executionId }) : null;
      const status = (run && run.status) || 'completed';
      if (pref.when === 'failures' && status !== 'failed') return { sent: 0, skipped: 'not a failure' };

      const trigger = run && run.trigger
        ? (run.trigger.type === 'cron' ? 'schedule' : run.trigger.type === 'fileWatch' ? 'file change' : run.trigger.type)
        : null;
      const text = formatRunMessage({
        workflowName: wf.name,
        status,
        summary: run && run.results && run.results.summary,
        duration: run && run.duration,
        errorMessage: run && run.error && run.error.message,
        trigger,
      });

      let sent = 0;
      const errors = [];
      for (const [name, svc] of Object.entries(channels)) {
        if (!svc || typeof svc.notifyUsers !== 'function') continue;
        if (pref.channels && pref.channels[name] === false) continue;
        try {
          sent += await svc.notifyUsers(text);
        } catch (err) {
          errors.push(`${name}: ${err.message}`);
        }
      }
      if (errors.length) log.warn('[run-notify]', errors.join('; '));
      return { sent, ...(errors.length ? { errors } : {}) };
    } catch (err) {
      log.warn('[run-notify] could not notify:', err.message);
      return { sent: 0, errors: [err.message] };
    }
  }

  return { notify };
}

module.exports = { createRunNotifier, formatRunMessage };
