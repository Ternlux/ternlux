/**
 * What a Data Explorer run is doing, step by step, for the Results panel.
 *
 * explorer:run (./index.js) makes one of these per run. Its own phases become
 * steps directly (step()); the DuckDB module and connector report finer events
 * (duckdb/index.js setProgressReporter), which onEvent turns into steps:
 *
 *   Finding other local file connections    8 found                    3 ms
 *   Views for Sample_data                   128 tables, already built  1 ms
 *   Working out column types: big.json      JSON · 9.7 GB, saved       18.6 s
 *   File column types already known         75 saved, 50 this session
 *   Running the statement in DuckDB                                    20 ms
 *
 * The list is sent to the window as it changes (throttled), and returned with
 * the result so the panel can keep it after the run.
 */

const path = require('path');

const SEND_EVERY_MS = 120;
// A file whose types took less than this folds into one summary line, so the
// list shows the files that cost something rather than every file in a folder.
const OWN_LINE_MS = 200;
const MAX_STEPS = 200;
const FORMAT_LABEL = { json: 'JSON', xlsx: 'Excel', csv: 'CSV' };

function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
  return `${n} B`;
}

function createRunProgress(sender, runId) {
  const startedAt = Date.now();
  const steps = [];
  const openTypes = new Map(); // file#sheet → step
  const openConnections = new Map(); // connection token → step
  let cachedStep = null;
  let quickStep = null;
  const quick = { files: 0, ms: 0 };
  const cachedCounts = { disk: 0, memory: 0 };
  let openStage = null;
  let timer = null;
  let finished = false;

  const send = () => {
    timer = null;
    if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) return;
    try { sender.send('explorer:progress', { runId, steps: snapshot() }); } catch { /* window closed */ }
  };
  const changed = () => {
    if (finished || timer) return;
    timer = setTimeout(send, SEND_EVERY_MS);
  };
  const snapshot = () => steps.map((s) => ({ ...s }));

  const add = (fields) => {
    if (steps.length >= MAX_STEPS) return { ...fields }; // detached: still mutable, not shown
    const step = { id: steps.length + 1, status: 'running', detail: null, ms: null, at: Date.now() - startedAt, ...fields };
    steps.push(step);
    changed();
    return step;
  };
  const end = (step, fields = {}) => {
    Object.assign(step, { status: 'done', ...fields });
    if (step.ms == null) step.ms = Date.now() - startedAt - step.at;
    changed();
  };

  /** Time one phase of the run as a step. `describe(result)` may add a detail. */
  async function step(label, work, { describe = null, hideUnderMs = 0 } = {}) {
    const s = add({ label });
    try {
      const result = await work();
      end(s, describe ? { detail: describe(result) } : {});
      if (hideUnderMs && s.ms < hideUnderMs) {
        const i = steps.indexOf(s);
        if (i >= 0) steps.splice(i, 1);
      }
      return result;
    } catch (err) {
      end(s, { status: 'failed', detail: err.message });
      throw err;
    }
  }

  /** Events from the DuckDB module and connector. */
  function onEvent(event) {
    if (!event || finished) return;
    if (event.kind === 'connection') {
      const label = `Views for ${event.name || 'connection'}`;
      if (event.phase === 'start') {
        openConnections.set(event.token, add({ label: `Building views for ${event.name || 'connection'}`, detail: 'checking its files' }));
        return;
      }
      if (event.phase === 'waiting') {
        const w = openConnections.get(event.token);
        if (w) { w.detail = 'another request is building them; waiting for it'; changed(); }
        return;
      }
      const s = openConnections.get(event.token) || add({ label });
      openConnections.delete(event.token);
      const tables = event.tables != null ? `${event.tables} table${event.tables === 1 ? '' : 's'}, ` : '';
      end(s, event.failed
        ? { label, status: 'failed', ms: event.ms, detail: event.error || 'could not be read' }
        : {
          label,
          ms: event.ms,
          detail: `${tables}${event.cached ? 'already built this session' : event.shared ? 'built by another request (waited for it)' : 'built now'}`,
        });
      return;
    }
    if (event.kind === 'types') {
      const name = `${path.basename(String(event.file || ''))}${event.sheet ? ` [${event.sheet}]` : ''}`;
      const key = `${event.file}#${event.sheet || ''}`;
      if (event.phase === 'start') {
        const bits = [FORMAT_LABEL[event.format] || event.format, formatBytes(event.size)].filter(Boolean);
        if (event.waiting) bits.push('already being worked out for another request');
        openTypes.set(key, add({
          label: `${event.waiting ? 'Waiting for column types' : 'Working out column types'}: ${name}`,
          detail: bits.join(' · '),
          waiting: Boolean(event.waiting),
        }));
      } else if (event.phase === 'done') {
        const s = openTypes.get(key);
        if (s) {
          openTypes.delete(key);
          if (s.waiting) {
            // A short wait is not worth a line; a long one says what it was.
            if ((event.ms || 0) < OWN_LINE_MS) {
              const i = steps.indexOf(s);
              if (i >= 0) steps.splice(i, 1);
              changed();
            } else {
              end(s, { ms: event.ms, label: `Waited for column types: ${name}` });
            }
          } else if ((event.ms || 0) < OWN_LINE_MS) {
            // Fast: drop its own line and count it in the summary instead.
            const i = steps.indexOf(s);
            if (i >= 0) steps.splice(i, 1);
            quick.files += 1;
            quick.ms += event.ms || 0;
            if (!quickStep) quickStep = add({ label: 'Worked out column types', status: 'done', ms: 0 });
            quickStep.detail = `${quick.files} file${quick.files === 1 ? '' : 's'} under ${OWN_LINE_MS} ms each, saved for next time`;
            quickStep.ms = quick.ms;
            changed();
          } else {
            end(s, { ms: event.ms, detail: `${s.detail ? `${s.detail}, ` : ''}saved for next time` });
          }
        }
      } else if (event.phase === 'cached') {
        cachedCounts[event.source === 'disk' ? 'disk' : 'memory'] += 1;
        if (!cachedStep) cachedStep = add({ label: 'File column types already known', status: 'done', ms: 0 });
        const parts = [];
        if (cachedCounts.disk) parts.push(`${cachedCounts.disk} from the saved cache`);
        if (cachedCounts.memory) parts.push(`${cachedCounts.memory} from this session`);
        cachedStep.detail = parts.join(', ');
        changed();
      }
      return;
    }
    if (event.kind === 'stage') {
      if (event.phase === 'start') {
        openStage = add({ label: event.label });
      } else if (openStage) {
        end(openStage, {
          ms: event.ms,
          ...(event.failed ? { status: 'failed' } : {}),
          ...(event.detail ? { detail: event.detail } : {}),
        });
        openStage = null;
      }
    }
  }

  /** True when the connector reported the statement itself (DuckDB does). */
  const reportedStatement = () => steps.some((s) => s.label.startsWith('Running the statement'));

  /** Stop sending, close anything still open, and hand back the final list. */
  function finish({ failed = false } = {}) {
    for (const s of steps) {
      if (s.status === 'running') end(s, failed ? { status: 'failed' } : {});
    }
    finished = true;
    if (timer) { clearTimeout(timer); timer = null; }
    send();
    return { steps: snapshot(), totalMs: Date.now() - startedAt };
  }

  return { step, onEvent, finish, add, end, reportedStatement };
}

module.exports = { createRunProgress, formatBytes };
