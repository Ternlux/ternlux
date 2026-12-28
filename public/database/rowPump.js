/**
 * A pausable row source read a batch at a time.
 *
 * MySQL and SQL Server hand rows over as events on a result stream. The Data
 * Explorer wants them in batches it asks for: the first MAX_ROWS (plus one, to
 * know whether there is more), then the next batch when the user scrolls. The
 * pump sits between the two: rows the driver delivers are buffered, the
 * stream is paused as soon as the batch asked for is full, and resumed when
 * the next one is asked for. Rows already in flight when it pauses are kept,
 * never dropped.
 *
 *   const pump = createRowPump({ pause: () => s.pause(), resume: () => s.resume() });
 *   s.on('data', pump.push); s.on('end', pump.end); s.on('error', pump.fail);
 *   const first = await pump.read(cap + 1);
 */

function createRowPump({ pause, resume }) {
  const buf = [];
  let ended = false;
  let error = null;
  let want = 0;
  let wake = null;
  let paused = false;

  const doPause = () => { if (!paused) { paused = true; pause(); } };
  const doResume = () => { if (paused) { paused = false; resume(); } };
  const notify = () => {
    if (wake && (buf.length >= want || ended || error)) {
      const w = wake;
      wake = null;
      w();
    }
  };

  return {
    push(row) {
      buf.push(row);
      if (buf.length >= want) doPause();
      notify();
    },
    end() { ended = true; notify(); },
    fail(err) { error = err || new Error('Read failed'); notify(); },
    get ended() { return ended; },
    get failed() { return error; },

    /**
     * Up to n rows. Fewer only when the result ended (or failed after
     * delivering some); [] once it is exhausted.
     */
    async read(n) {
      want = n;
      if (buf.length < n && !ended && !error) {
        await new Promise((r) => { wake = r; doResume(); });
      }
      want = 0;
      if (buf.length === 0 && error) throw error;
      if (!ended && !error) doPause();
      return buf.splice(0, n);
    },
  };
}

module.exports = { createRowPump };
