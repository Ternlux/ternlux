/**
 * Saved dashboards — the Dashboard tab's local store.
 *
 * A dashboard is a presentation the chat built (plugins/skills/presentation):
 * its layout, its datasets and the analysis function the user approved. Saving
 * copies it out of the chat into this collection (ternlux-dashboards.db in
 * userData); Refresh re-runs the saved analysis and replaces the datasets.
 *
 * The presentation is kept as one JSON string, not as a nested document: dataset
 * rows carry whatever column names the data has, and NeDB refuses keys with a
 * "." or a leading "$".
 */

const crypto = require('crypto');

const KPI_PREVIEW = 3;

/**
 * Refresh runs code again without asking, so it must be code the user really
 * approved. When an approved analysis produces a dashboard, the main process
 * signs its code with a key only it holds (userData/dashboard-signing.key);
 * Refresh runs nothing whose signature does not match. A presentation edited in
 * the chat history, or one a model wrote itself, cannot carry new code into a run.
 */
function createSigner(keyFile) {
  const fs = require('fs');
  let key = null;
  const getKey = () => {
    if (key) return key;
    try { key = fs.readFileSync(keyFile); } catch (_) { /* first use */ }
    if (!key || key.length < 32) {
      key = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, key, { mode: 0o600 });
    }
    return key;
  };
  const mac = (code) => crypto.createHmac('sha256', getKey()).update(String(code)).digest('hex');
  return {
    sign: (code) => mac(code),
    verify: (code, signature) => {
      if (typeof code !== 'string' || typeof signature !== 'string' || signature.length !== 64) return false;
      return crypto.timingSafeEqual(Buffer.from(mac(code), 'hex'), Buffer.from(signature, 'hex'));
    },
  };
}

/** Sign a freshly approved presentation's analysis in place. */
function signPresentation(presentation, signer) {
  if (presentation && presentation.analysis && typeof presentation.analysis.code === 'string') {
    presentation.analysis.signature = signer.sign(presentation.analysis.code);
  }
  return presentation;
}

/** Wrap a refresh function so it only ever runs signed code. */
function guardedRefresh(refresh, signer) {
  return (presentation) => {
    const a = presentation && presentation.analysis;
    if (!a || !a.code) throw new Error('This dashboard has no saved analysis to re-run. Ask the assistant to build it again.');
    if (!signer.verify(a.code, a.signature)) {
      throw new Error('This dashboard\'s analysis was not approved on this computer, so it will not run. Ask the assistant to build it again.');
    }
    return refresh(presentation);
  };
}

/** The chat-side identity of a presentation, so saving twice updates one row. */
const sourceKey = (p) => (p && (p.id || (p.createdAt && `${p.createdAt}|${p.title || ''}`))) || null;

function aggregate(rows, column, agg) {
  const vals = rows.map((r) => r && r[column]);
  if (agg === 'count') return vals.filter((v) => v != null && v !== '').length;
  if (agg === 'last') return [...vals].reverse().find((v) => v != null) ?? null;
  if (agg === 'first' || !agg) return vals.find((v) => v != null) ?? null;
  const nums = vals.filter((v) => typeof v === 'number');
  if (!nums.length) return null;
  if (agg === 'sum') return nums.reduce((a, b) => a + b, 0);
  if (agg === 'avg') return nums.reduce((a, b) => a + b, 0) / nums.length;
  if (agg === 'min') return Math.min(...nums);
  if (agg === 'max') return Math.max(...nums);
  return nums[0];
}

function checkPresentation(p) {
  if (!p || typeof p !== 'object' || !Array.isArray(p.sections) || !p.datasets || typeof p.datasets !== 'object') {
    throw new Error('Not a dashboard: it needs sections and datasets.');
  }
}

/** The list view's row: no datasets, just enough for a card. */
function summary(doc) {
  const p = JSON.parse(doc.payload);
  const datasets = p.datasets || {};
  return {
    id: doc.id,
    title: doc.title,
    subtitle: p.subtitle || '',
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    refreshedAt: p.refreshedAt || p.createdAt || null,
    refreshable: !!(p.analysis && p.analysis.code),
    sections: (p.sections || []).length,
    visuals: (p.sections || []).reduce((n, s) => n + ((s && s.visuals) || []).length, 0),
    kpis: (p.kpis || []).slice(0, KPI_PREVIEW).map((k) => ({
      label: k.label,
      format: k.format,
      currency: k.currency,
      value: datasets[k.dataset] ? aggregate(datasets[k.dataset].rows || [], k.column, k.agg) : null,
    })),
  };
}

/**
 * @param {object}   options
 * @param {object}   options.db       NeDB datastore (insertAsync / findAsync / findOneAsync / updateAsync / removeAsync)
 * @param {function} options.refresh  async (presentation) => presentation with new datasets
 */
function createDashboardStore({ db, refresh }) {
  const inFlight = new Map(); // id -> Promise, so two clicks run the analysis once

  async function load(id) {
    const doc = await db.findOneAsync({ id: String(id || '') });
    if (!doc) throw new Error('That dashboard no longer exists.');
    return doc;
  }

  const full = (doc) => ({ ...summary(doc), presentation: JSON.parse(doc.payload) });

  async function write(doc, presentation) {
    const now = new Date().toISOString();
    const title = String(presentation.title || 'Dashboard').slice(0, 200);
    await db.updateAsync({ id: doc.id }, { $set: { title, payload: JSON.stringify(presentation), updatedAt: now } }, {});
    return full({ ...doc, title, payload: JSON.stringify(presentation), updatedAt: now });
  }

  return {
    async list() {
      const docs = await db.findAsync({}).sort({ updatedAt: -1 });
      return docs.map(summary);
    },

    get: async (id) => full(await load(id)),

    /** Which saved dashboard, if any, came from this chat presentation. */
    async findBySource(presentation) {
      const key = sourceKey(presentation);
      if (!key) return null;
      const doc = await db.findOneAsync({ sourceKey: key });
      return doc ? doc.id : null;
    },

    /** Save a chat presentation. Saving the same one again updates its row. */
    async save({ presentation, sourceChatId = null }) {
      checkPresentation(presentation);
      const key = sourceKey(presentation);
      const existing = key ? await db.findOneAsync({ sourceKey: key }) : null;
      if (existing) return { ...(await write(existing, presentation)), created: false };
      const now = new Date().toISOString();
      const doc = {
        id: crypto.randomUUID(),
        sourceKey: key,
        sourceChatId: sourceChatId ? String(sourceChatId) : null,
        title: String(presentation.title || 'Dashboard').slice(0, 200),
        payload: JSON.stringify(presentation),
        createdAt: now,
        updatedAt: now,
      };
      await db.insertAsync(doc);
      return { ...full(doc), created: true };
    },

    async rename(id, title) {
      const t = String(title || '').trim();
      if (!t) throw new Error('A dashboard needs a name.');
      const doc = await load(id);
      return write(doc, { ...JSON.parse(doc.payload), title: t });
    },

    async remove(id) {
      const doc = await db.findOneAsync({ id: String(id || '') });
      const n = await db.removeAsync({ id: String(id || '') }, {});
      // Deleting is permanent: leave a trace of what went, for support.
      if (doc) console.log(`[dashboards] deleted "${doc.title}" (${doc.id})`);
      return { removed: n > 0 };
    },

    /** Re-run the saved analysis and store the new datasets. */
    refresh(id) {
      const key = String(id || '');
      if (inFlight.has(key)) return inFlight.get(key);
      const job = (async () => {
        const doc = await load(key);
        const next = await refresh(JSON.parse(doc.payload));
        checkPresentation(next);
        return write(doc, next);
      })().finally(() => inFlight.delete(key));
      inFlight.set(key, job);
      return job;
    },
  };
}

/**
 * IPC for the Dashboard tab and the chat's "Save to Dashboard". Every handler
 * answers { success, ... } and never throws across IPC.
 */
function registerDashboards({ ipcMain, getDb, refreshPresentation: rawRefresh, signer }) {
  const refreshPresentation = guardedRefresh(rawRefresh, signer);
  let store = null;
  const s = () => {
    if (!store) store = createDashboardStore({ db: getDb('dashboards'), refresh: refreshPresentation });
    return store;
  };
  const handle = (channel, fn) => ipcMain.handle(channel, async (_e, args = {}) => {
    try { return { success: true, ...(await fn(args || {})) }; } catch (err) {
      console.error(`[${channel}]`, err);
      return { success: false, message: err.message || String(err) };
    }
  });
  handle('dashboards:list', async () => ({ dashboards: await s().list() }));
  handle('dashboards:get', async ({ id }) => ({ dashboard: await s().get(id) }));
  handle('dashboards:find-by-source', async ({ presentation }) => ({ id: await s().findBySource(presentation) }));
  handle('dashboards:save', async ({ presentation, sourceChatId }) => ({ dashboard: await s().save({ presentation, sourceChatId }) }));
  handle('dashboards:rename', async ({ id, title }) => ({ dashboard: await s().rename(id, title) }));
  handle('dashboards:delete', async ({ id }) => s().remove(id));
  handle('dashboards:refresh', async ({ id }) => ({ dashboard: await s().refresh(id) }));
  // A dashboard still in the chat (not saved): refresh it and hand it back for
  // the chat to keep. Same code, same read-only run.
  handle('dashboards:refresh-presentation', async ({ presentation }) => {
    checkPresentation(presentation);
    return { presentation: await refreshPresentation(presentation) };
  });
  return { store: s };
}

module.exports = {
  createDashboardStore, registerDashboards, createSigner, signPresentation, guardedRefresh, sourceKey,
  _test: { summary, aggregate },
};
