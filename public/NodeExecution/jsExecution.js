/**
 * A JavaScript run outside a workflow, recorded as an execution of its own.
 *
 * The assistant's approved run_javascript code, code an MCP client sent, and a
 * dashboard refresh all run through the javascript-executor skill with no
 * workflow around them, so before this they left nothing in the Executions tab.
 * Each one now gets a row with `kind: 'javascript'`, the code that ran, and the
 * trace the sandbox writes (the HTTP requests it made, MCP tool calls, ctx.log
 * lines) through the same AsyncLocalStorage sink a workflow node uses.
 *
 * Inside a workflow run this does nothing extra: the skill's trace already lands
 * on the node that called it, and a second row would count the run twice.
 *
 * Like executionLog.js, nothing here may fail the run: a record that cannot be
 * written is skipped and the code's result is returned unchanged.
 */

const { createExecutionSink, runWithExecutionLog, isTracing, truncate } = require('./executionLog');

// Where a run came from. Stored as trigger.type, which is what the Executions
// tab filters on.
const SOURCES = { chat: 'chat', mcp: 'mcp', dashboard: 'dashboard' };

const MAX_CODE_CHARS = 20000;
const JS_NODE_ID = 'javascript';

/**
 * Take every saved credential value out of `text` (plain and URL-encoded).
 * The same rule as the sandbox's request log: match the value, not a name.
 */
function redactor(values) {
  const list = [];
  for (const v of values || []) {
    const s = v == null ? '' : String(v);
    if (s.length < 4) continue;
    list.push(s);
    const enc = encodeURIComponent(s);
    if (enc !== s) list.push(enc, enc.replace(/%20/g, '+'));
  }
  list.sort((a, b) => b.length - a.length);
  return (text) => {
    if (text == null) return text;
    let out = String(text);
    for (const s of list) if (out.includes(s)) out = out.split(s).join('[redacted]');
    return out;
  };
}

function newExecutionId() {
  return `js_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function safeUpdate(db, executionId, set) {
  try {
    await db.updateAsync({ executionId }, { $set: set }, {});
  } catch (err) {
    console.warn('[JS Execution] could not update record:', err.message);
  }
}

/**
 * Run `fn` as a JavaScript execution.
 *
 * @param {object}   opts
 * @param {Function} opts.getDb   The main process's collection getter.
 * @param {string}   opts.source  'chat' | 'mcp' | 'dashboard'.
 * @param {string}   [opts.title] What the row is called, e.g. the user's request.
 * @param {string}   [opts.code]  The function that runs. Generated code reads
 *   credentials at run time rather than holding them, but it is redacted
 *   anyway in case one was written into it.
 * @param {string[]} [opts.secretValues] Every saved connection credential
 *   value (helpers.savedCredentialValues); taken out of the title, the code
 *   and the error before they are stored.
 * @param {Function} fn  Does the run; resolves to the rows it returned.
 */
async function withJsExecution({ getDb, source, title, code, secretValues = [] }, fn) {
  if (isTracing() || typeof getDb !== 'function') return fn();

  let db;
  try { db = getDb('executions'); } catch (_) { return fn(); }

  const executionId = newExecutionId();
  const started = Date.now();
  const redact = redactor(secretValues);
  const label = redact(String(title || '')).trim().replace(/\s+/g, ' ').slice(0, 160) || 'JavaScript run';
  const record = {
    executionId,
    kind: 'javascript',
    workflowId: null,
    workflowName: label,
    status: 'running',
    startTime: new Date(started).toISOString(),
    endTime: null,
    duration: null,
    currentNodeId: JS_NODE_ID,
    currentNodeName: 'JavaScript',
    totalSteps: 1,
    executionOrder: [JS_NODE_ID],
    nodeExecutions: [],
    logs: [],
    results: { totalRecordsProcessed: 0, summary: '' },
    code: code ? truncate(redact(String(code)), MAX_CODE_CHARS) : null,
    trigger: { type: SOURCES[source] || 'chat', user: 'local' },
    username: 'local',
  };

  let recorded = true;
  try {
    await db.insertAsync(record);
  } catch (err) {
    console.warn('[JS Execution] could not create record:', err.message);
    recorded = false;
  }
  if (!recorded) return fn();

  const sink = createExecutionSink(db, executionId);
  const finish = async (status, extra) => {
    await sink.flush();
    const endTime = Date.now();
    await safeUpdate(db, executionId, {
      status,
      endTime: new Date(endTime).toISOString(),
      duration: endTime - started,
      currentNodeId: null,
      nodeExecutions: [{
        nodeId: JS_NODE_ID,
        nodeName: 'JavaScript',
        status,
        duration: endTime - started,
        metrics: { recordsProcessed: extra.records || 0 },
      }],
      ...(extra.set || {}),
    });
  };

  try {
    const result = await runWithExecutionLog(sink, JS_NODE_ID, fn);
    const rows = Array.isArray(result) ? result.length : 0;
    await finish('completed', {
      records: rows,
      set: { results: { totalRecordsProcessed: rows, summary: `${rows} rows returned` } },
    });
    return result;
  } catch (err) {
    await finish('failed', {
      set: { error: { message: truncate(redact(err && err.message ? err.message : String(err)), 2000) } },
    });
    throw err;
  }
}

module.exports = { withJsExecution, JS_NODE_ID };
