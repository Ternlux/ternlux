/**
 * Asking the user before an outside AI app's code runs.
 *
 * An MCP client's run_javascript call parks its code here and waits, and so
 * does a run_workflow call, with the workflow it wants to run. The app window
 * shows the request (src/components/Settings/McpCodeApproval.js); the user
 * clicks Run or Don't run, and the answer comes back through
 * `mcp:approval-response`. Nothing runs without that click: no window, a
 * closed window, or no answer within the timeout all count as "no".
 *
 * Requests are shown one at a time, oldest first.
 */

const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_WAITING = 5;

/**
 * @param {object}   options
 * @param {function} options.send     (channel, payload) => number of windows it reached
 * @param {function} [options.alert]  (request) => void — get the user's attention (notification, dock bounce)
 * @param {number}   [options.timeoutMs]
 */
function createApprovals({ send, alert = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const waiting = new Map(); // id -> { request, resolve, timer }

  const publicView = ({ id, kind, code, workflow, explanation, client, createdAt, expiresAt }) => ({
    id, kind, code, workflow, explanation, client, createdAt, expiresAt,
  });

  function settle(id, verdict) {
    const entry = waiting.get(id);
    if (!entry) return false;
    waiting.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(verdict);
    // Every window drops the card, whichever one answered.
    send('mcp:approval-closed', { id, verdict });
    return true;
  }

  /**
   * Wait for the user's answer.
   * @param {object} req
   * @param {'code'|'workflow'} [req.kind] What is asking to run.
   * @param {string} [req.code]      For 'code': the function.
   * @param {object} [req.workflow]  For 'workflow': { id, name, description,
   *   steps: [{ label, type }], writes: [label] } — what the card shows.
   * @returns {Promise<'approved'|'declined'|'timeout'|'unavailable'|'busy'>}
   */
  function request({ kind = 'code', code = '', workflow = null, explanation = '', client = '' }) {
    if (waiting.size >= MAX_WAITING) return Promise.resolve('busy');
    const now = Date.now();
    const req = {
      id: crypto.randomUUID(),
      kind: kind === 'workflow' ? 'workflow' : 'code',
      code: String(code || ''),
      workflow: kind === 'workflow' && workflow ? workflow : null,
      explanation: String(explanation || '').slice(0, 2000),
      client: String(client || '').slice(0, 80),
      createdAt: now,
      expiresAt: now + timeoutMs,
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(req.id, 'timeout'), timeoutMs);
      waiting.set(req.id, { request: req, resolve, timer });
      const reached = send('mcp:approval-request', publicView(req));
      if (!reached) { settle(req.id, 'unavailable'); return; }
      try { alert(req); } catch (_) { /* attention is best-effort */ }
    });
  }

  return {
    request,
    /** The renderer's answer. Only an explicit `true` approves. */
    respond: (id, approved) => settle(id, approved === true ? 'approved' : 'declined'),
    /** What is waiting, for a window that opened after the request was sent. */
    pending: () => [...waiting.values()].map((e) => publicView(e.request)),
    /** Refuse everything waiting — e.g. the user switched code running off. */
    declineAll: () => { for (const id of [...waiting.keys()]) settle(id, 'declined'); },
  };
}

module.exports = { createApprovals, DEFAULT_TIMEOUT_MS };
