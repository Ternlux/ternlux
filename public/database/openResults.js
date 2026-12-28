/**
 * Open Data Explorer results: the rest of a result, read on demand.
 *
 * A run shows the first MAX_ROWS rows. When there were more, the connector
 * hands back the query it left open (`res.more`), and it is kept here under a
 * result id so the grid can ask for the next batch as the user scrolls. The
 * statement is never run a second time: each batch is read from the same
 * cursor, stream or result set the first batch came from, so rows neither
 * repeat nor go missing between batches, and a warehouse that bills per query
 * is not billed again.
 *
 * The contract a connector implements (see connectorMore below):
 *
 *   res.more = {
 *     pending: [row, …],   rows already read past the first batch (the
 *                          "one past the cap" probe row, usually)
 *     read(n) → rows       up to n more rows; [] once the result is exhausted.
 *                          May return fewer than n without being finished.
 *     close()              release the cursor / connection. Safe to call twice.
 *   }
 *
 * An open result holds a database connection (Postgres, MySQL, SQL Server,
 * MongoDB) or a DuckDB stream, so it does not stay open forever: it closes
 * after IDLE_MS without a read, when its result is exhausted, when the user
 * runs again or closes the tab, and the oldest is closed once MAX_OPEN are
 * open.
 */

const crypto = require('crypto');

const IDLE_MS = 10 * 60 * 1000;
const MAX_OPEN = 8;

const open = new Map(); // id → entry

function touch(entry) {
  entry.lastUsed = Date.now();
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { closeResult(entry.id, 'idle'); }, IDLE_MS);
  if (entry.timer.unref) entry.timer.unref();
}

/**
 * Keep a result open. `convert` turns the connector's raw rows into what the
 * grid shows (array rows to objects, values made safe to cross IPC); it is
 * applied to every later batch exactly as it was to the first.
 *
 * @returns {string} the result id the renderer asks for more with
 */
function keepOpen(more, { convert = (rows) => rows, label = '' } = {}) {
  if (open.size >= MAX_OPEN) {
    const oldest = [...open.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (oldest) closeResult(oldest.id, 'too many open');
  }
  const id = crypto.randomUUID();
  const entry = {
    id,
    label,
    more,
    convert,
    pending: Array.isArray(more.pending) ? [...more.pending] : [],
    exhausted: false,
    served: 0,
    chain: Promise.resolve(),
    lastUsed: Date.now(),
    timer: null,
  };
  open.set(id, entry);
  touch(entry);
  return id;
}

/**
 * Up to `n` rows more, then whether any are left. One past `n` is read so
 * "is there more?" is observed rather than assumed, the same as the first
 * batch. Reads of one result run one after another, never interleaved.
 */
function readMore(id, n) {
  const entry = open.get(id);
  if (!entry) {
    return Promise.resolve({
      success: false,
      expired: true,
      message: 'This result is no longer open. Run the query again to keep reading.',
    });
  }
  const want = Math.max(1, Number(n) || 1);
  const run = entry.chain.then(async () => {
    if (!open.has(id)) return { success: false, expired: true, message: 'This result was closed.' };
    touch(entry);
    try {
      while (!entry.exhausted && entry.pending.length < want + 1) {
        // eslint-disable-next-line no-await-in-loop
        const got = await entry.more.read(want + 1 - entry.pending.length);
        if (!Array.isArray(got) || got.length === 0) {
          entry.exhausted = true;
          break;
        }
        for (const row of got) entry.pending.push(row);
      }
      const raw = entry.pending.splice(0, want);
      const hasMore = entry.pending.length > 0;
      entry.served += raw.length;
      const rows = entry.convert(raw);
      if (!hasMore) closeResult(id, 'exhausted');
      return { success: true, rows, hasMore, served: entry.served };
    } catch (err) {
      closeResult(id, 'error');
      return {
        success: false,
        message: `Could not read more rows: ${err && err.message ? err.message : err}. Run the query again.`,
      };
    }
  });
  entry.chain = run.catch(() => {});
  return run;
}

function closeResult(id, _why) {
  const entry = open.get(id);
  if (!entry) return false;
  open.delete(id);
  if (entry.timer) clearTimeout(entry.timer);
  // Wait for a read in flight before closing what it is reading from.
  entry.chain.then(() => {
    try {
      const done = entry.more.close && entry.more.close();
      if (done && typeof done.catch === 'function') done.catch(() => {});
    } catch (_) { /* already closed */ }
  });
  return true;
}

function closeAll() {
  for (const id of [...open.keys()]) closeResult(id, 'shutdown');
}

/**
 * A result that is already all in memory — a connector that cannot stop a
 * query early returns every row, and the grid still pages through them.
 */
function arrayMore(rows) {
  let at = 0;
  return {
    pending: [],
    read: async (n) => {
      const slice = rows.slice(at, at + n);
      at += slice.length;
      return slice;
    },
    close: () => { at = rows.length; },
  };
}

const openCount = () => open.size;

module.exports = {
  keepOpen, readMore, closeResult, closeAll, arrayMore, openCount, IDLE_MS, MAX_OPEN,
};
