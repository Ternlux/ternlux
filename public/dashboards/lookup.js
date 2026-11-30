/**
 * Read-only dashboard lookups for the AI: the chat's list_dashboards and
 * get_dashboard tools, and the same two over MCP. A dashboard is either saved
 * (the Dashboards tab, ternlux-dashboards.db) or lives only in a chat message
 * (chatSessions); both are found here. Nothing is written and nothing is run.
 */

const DEFAULT_ROWS = 20;
const MAX_ROWS = 200;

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

const parse = (doc) => { try { return JSON.parse(doc.payload); } catch (_) { return null; } };

/** Dashboards still only in chat messages: [{ presentation, chatId, chatTitle }]. */
async function chatDashboards(getDb) {
  let sessions = [];
  try { sessions = await getDb('chatSessions').findAsync({}); } catch (_) { return []; }
  const out = [];
  for (const s of sessions) {
    for (const m of (s && s.messages) || []) {
      if (m && m.presentation && Array.isArray(m.presentation.sections)) {
        out.push({ presentation: m.presentation, chatId: s.id, chatTitle: s.title || '' });
      }
    }
  }
  return out;
}

async function listDashboards(getDb) {
  const saved = (await getDb('dashboards').findAsync({}).sort({ updatedAt: -1 }))
    .map((doc) => ({ doc, p: parse(doc) })).filter((x) => x.p);
  const savedKeys = new Set(saved.map((x) => x.doc.sourceKey).filter(Boolean));
  const shape = (p) => ({
    title: p.title,
    subtitle: p.subtitle || '',
    sections: (p.sections || []).map((s) => s.heading),
    kpis: (p.kpis || []).map((k) => k.label),
    dataAsOf: p.refreshedAt || p.createdAt || null,
    refreshable: !!(p.analysis && p.analysis.code),
  });
  return {
    saved: saved.map(({ doc, p }) => ({ id: doc.id, ...shape(p) })),
    // Built in a chat but never saved to the Dashboards tab.
    inChats: (await chatDashboards(getDb))
      .filter((c) => !savedKeys.has(sourceKey(c.presentation)))
      .map((c) => ({ id: sourceKey(c.presentation), chat: c.chatTitle, ...shape(c.presentation) })),
    note: 'Call get_dashboard with an id for the numbers, charts, written findings and the analysis code.',
  };
}

async function getDashboard(getDb, { id, rows } = {}) {
  const want = String(id || '').trim();
  if (!want) throw new Error('id is required (from list_dashboards)');
  const limit = Math.max(0, Math.min(MAX_ROWS, Number.isFinite(Number(rows)) ? Math.floor(Number(rows)) : DEFAULT_ROWS));

  const db = getDb('dashboards');
  let doc = await db.findOneAsync({ id: want });
  if (!doc) doc = await db.findOneAsync({ sourceKey: want });
  let p = doc ? parse(doc) : null;
  let where = doc ? { saved: true, savedId: doc.id } : null;
  if (!p) {
    const hit = (await chatDashboards(getDb)).find((c) => sourceKey(c.presentation) === want);
    if (hit) { p = hit.presentation; where = { saved: false, chat: hit.chatTitle }; }
  }
  if (!p) throw new Error(`No dashboard with id "${want}". Call list_dashboards for the ids.`);

  const datasets = p.datasets || {};
  return {
    id: want,
    ...where,
    title: p.title,
    subtitle: p.subtitle || '',
    summary: p.summary || '',
    dataAsOf: p.refreshedAt || p.createdAt || null,
    writtenAt: p.createdAt || null,
    // The text was written from the first run; Refresh only replaced the numbers.
    textOlderThanData: !!p.textStale,
    refreshable: !!(p.analysis && p.analysis.code),
    kpis: (p.kpis || []).map((k) => {
      const ds = datasets[k.dataset];
      const value = ds ? aggregate(ds.rows || [], k.column, k.agg) : null;
      const before = ds && k.compare ? aggregate(ds.rows || [], k.compare, k.agg) : null;
      return {
        label: k.label, value: typeof value === 'number' ? Math.round(value * 10000) / 10000 : value, format: k.format, currency: k.currency || undefined, note: k.note || undefined,
        ...(typeof value === 'number' && typeof before === 'number' && before !== 0
          ? { changePct: Math.round(((value - before) / Math.abs(before)) * 1000) / 10 } : {}),
      };
    }),
    sections: (p.sections || []).map((s) => ({
      heading: s.heading,
      narrative: s.narrative,
      insights: s.insights,
      visuals: (s.visuals || []).map((v) => ({
        type: v.type, title: v.title, dataset: v.dataset, x: v.x, y: v.y, series: v.series || undefined,
      })),
    })),
    datasets: Object.values(datasets).map((d) => ({
      name: d.name,
      description: d.description,
      columns: (d.columns || []).map((c) => `${c.name} (${c.type})`),
      rowCount: (d.rows || []).length,
      rows: (d.rows || []).slice(0, limit),
      ...((d.rows || []).length > limit ? { truncated: true } : {}),
    })),
    analysisCode: p.analysis && p.analysis.code ? p.analysis.code : null,
  };
}

module.exports = { listDashboards, getDashboard };
