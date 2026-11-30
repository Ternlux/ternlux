/**
 * Dashboards: the presentation skill's refreshable output, the saved-dashboard
 * store, the signature that keeps Refresh to approved code, and the renderer's
 * data shaping for the newer visual types.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Datastore = require('@seald-io/nedb');

const skill = require('../../plugins/skills/presentation');
const jsSkill = require('../../plugins/skills/javascript-executor');
const {
  createDashboardStore, registerDashboards, createSigner, signPresentation, guardedRefresh, sourceKey,
} = require('../../public/dashboards/store');

const { cleanVisual, cleanKpi, buildWriterPrompt, VISUAL_TYPES } = skill._test;

const DS = [
  { name: 'kpi_totals', description: 'Totals, last 12 months', rows: [{ revenue: 1200, revenue_previous: 1000, target: 1500 }] },
  { name: 'by_month', description: 'Revenue per month', rows: [{ month: '2025-01', region: 'EU', revenue: 100 }, { month: '2025-02', region: 'US', revenue: 140 }] },
  { name: 'values', description: 'Raw order values', rows: [{ amount: 3 }, { amount: 9 }] },
];
const datasets = skill.normalizeDatasets(DS);
const byName = new Map(datasets.map((d) => [d.name, d]));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tl-dash-'));
const memDb = () => new Datastore({ inMemoryOnly: true });

function presentationFixture(extra = {}) {
  return {
    version: 2, id: 'p-1', title: 'Sales', subtitle: 'Last 12 months', summary: '',
    kpis: [{ label: 'Revenue', dataset: 'kpi_totals', column: 'revenue', agg: 'first', format: 'currency' }],
    sections: [{ heading: 'Trend', narrative: '', insights: [], visuals: [{ type: 'line', dataset: 'by_month', x: 'month', y: ['revenue'] }] }],
    datasets: Object.fromEntries(datasets.map((d) => [d.name, d])),
    createdAt: '2026-01-01T00:00:00.000Z', refreshedAt: '2026-01-01T00:00:00.000Z',
    analysis: { code: 'async function transform(r, ctx) { return []; }', explanation: '' },
    ...extra,
  };
}

// ── The skill ──────────────────────────────────────────────────────────────

test('the analysis brief makes the code compute dates from the day it runs', () => {
  const brief = skill.buildAnalysisRequest({ request: 'sales', answers: 'last 12 months' });
  assert.match(brief, /DATES ARE RELATIVE TO THE RUN/);
  assert.match(brief, /CURRENT_DATE/);
  assert.match(brief, /new Date\(\)/);
  assert.match(brief, /Never write today's date/);
  assert.match(brief, /fixed literal dates only when the user asked for a fixed period/);
});

test('the writer is offered all 20 visual types and the KPI extras', () => {
  assert.strictEqual(VISUAL_TYPES.length, 20);
  const prompt = buildWriterPrompt({ request: 'x', answers: 'y', datasets });
  for (const t of VISUAL_TYPES) assert.ok(prompt.includes(t), `prompt mentions ${t}`);
  assert.match(prompt, /"compare"/);
  assert.match(prompt, /"trend"/);
  assert.match(prompt, /"target"/);
});

test('visuals that cannot draw fall back instead of breaking', () => {
  const heat = cleanVisual({ type: 'heatmap', dataset: 'by_month', x: 'month', y: ['revenue'] }, byName);
  assert.strictEqual(heat.type, 'table', 'heatmap needs a series column');
  const heatOk = cleanVisual({ type: 'heatmap', dataset: 'by_month', x: 'month', series: 'region', y: ['revenue'] }, byName);
  assert.strictEqual(heatOk.type, 'heatmap');
  const multiples = cleanVisual({ type: 'small_multiples', dataset: 'by_month', x: 'month', y: ['revenue'] }, byName);
  assert.strictEqual(multiples.type, 'line');
  const dumbbell = cleanVisual({ type: 'dumbbell', dataset: 'by_month', x: 'month', y: ['revenue'] }, byName);
  assert.strictEqual(dumbbell.type, 'hbar', 'dumbbell needs two measures');
  const goal = cleanVisual({ type: 'goal', dataset: 'kpi_totals', y: ['revenue', 'target'] }, byName);
  assert.strictEqual(goal.type, 'goal');
  assert.strictEqual(cleanVisual({ type: 'nonsense', dataset: 'by_month', x: 'month', y: ['revenue'] }, byName).type, 'bar');
  assert.strictEqual(cleanVisual({ type: 'funnel', dataset: 'missing', y: ['a'] }, byName), null);
});

test('a histogram keeps its one numeric column even when it is the only column', () => {
  const v = cleanVisual({ type: 'histogram', dataset: 'values', y: ['amount'] }, byName);
  assert.strictEqual(v.type, 'histogram');
  assert.strictEqual(v.x, null);
  assert.deepStrictEqual(v.y, ['amount']);
});

test('KPI compare, trend and target are kept only when the data has them', () => {
  const k = cleanKpi({
    label: 'Revenue', dataset: 'kpi_totals', column: 'revenue', compare: 'revenue_previous', goodWhen: 'down',
    trend: { dataset: 'by_month', x: 'month', y: 'revenue' }, targetColumn: 'target', target: 900,
  }, byName);
  assert.strictEqual(k.compare, 'revenue_previous');
  assert.strictEqual(k.goodWhen, 'down');
  assert.deepStrictEqual(k.trend, { dataset: 'by_month', x: 'month', y: 'revenue' });
  assert.strictEqual(k.targetColumn, 'target');
  assert.strictEqual(k.target, 900);
  const bad = cleanKpi({
    dataset: 'kpi_totals', column: 'revenue', compare: 'nope', trend: { dataset: 'by_month', y: 'region' }, target: -1,
  }, byName);
  assert.strictEqual(bad.compare, null);
  assert.strictEqual(bad.trend, null, 'a trend on a text column is dropped');
  assert.strictEqual(bad.target, null);
});

test('writePresentation keeps the approved code, an id and the refresh time', async () => {
  const helpers = {
    pluginManager: { getSkill: () => jsSkill },
    callAI: async () => JSON.stringify({ title: 'Sales', kpis: [], sections: [] }),
  };
  const p = await skill.writePresentation({
    request: 'r', answers: 'a', datasets, helpers, analysis: { code: 'async function transform(){return []}', explanation: 'why' },
  });
  assert.strictEqual(p.version, 2);
  assert.match(p.id, /^[0-9a-f-]{36}$/);
  assert.strictEqual(p.analysis.code, 'async function transform(){return []}');
  assert.strictEqual(p.refreshedAt, p.createdAt);
});

test('refreshPresentation swaps the datasets and keeps the layout', async () => {
  const before = presentationFixture();
  const after = await skill.refreshPresentation(before, async (code) => {
    assert.strictEqual(code, before.analysis.code);
    return [{ name: 'by_month', rows: [{ month: '2026-01', revenue: 999 }] }];
  });
  assert.deepStrictEqual(after.sections, before.sections);
  assert.strictEqual(after.title, before.title);
  assert.deepStrictEqual(Object.keys(after.datasets), ['by_month']);
  assert.strictEqual(after.datasets.by_month.rows[0].revenue, 999);
  assert.notStrictEqual(after.refreshedAt, before.refreshedAt);
  assert.strictEqual(after.textStale, true, 'new numbers: the written text is now older than the data');
  const same = await skill.refreshPresentation(before, async () => DS);
  assert.strictEqual(same.textStale, false, 'same numbers: nothing to warn about');
  const stays = await skill.refreshPresentation(after, async () => DS);
  assert.strictEqual(stays.textStale, true, 'once stale, stays stale until rebuilt');
  await assert.rejects(skill.refreshPresentation({ ...before, analysis: null }, async () => []), /no saved analysis/);
});

test('Refresh runs read-only: a write inside the saved analysis is blocked', async () => {
  const { refreshPresentation } = require('../../public/chat/chatAssistant');
  const issued = [];
  const helpers = {
    pluginManager: { getSkill: (id) => (id === 'presentation' ? skill : jsSkill) },
    connections: [{ id: 'p1', name: 'warehouse', dbType: 'postgres' }],
    getConnection: (ref) => helpers.connections.find((c) => c.id === ref || c.name === ref),
    runQuery: async (connection, query) => { issued.push(query); return [{ month: '2026-02', revenue: 5 }]; },
  };
  const ok = await refreshPresentation({
    presentation: presentationFixture({ analysis: { code: 'async function transform(r, ctx) { return [{ name: "by_month", rows: await ctx.runQuery("warehouse", "SELECT month, revenue FROM sales WHERE month >= CURRENT_DATE - INTERVAL \'12 months\'") }]; }' } }),
    helpers,
  });
  assert.strictEqual(ok.datasets.by_month.rows[0].revenue, 5);
  await assert.rejects(refreshPresentation({
    presentation: presentationFixture({ analysis: { code: 'async function transform(r, ctx) { await ctx.runQuery("warehouse", "DELETE FROM sales"); return []; }' } }),
    helpers,
  }), /read-only/);
  assert.ok(!issued.some((q) => /DELETE/.test(q)), 'the DELETE never reached the database');
});

// ── The store ──────────────────────────────────────────────────────────────

test('save, list, get, rename and delete a dashboard', async () => {
  const store = createDashboardStore({ db: memDb(), refresh: async (p) => p });
  const saved = await store.save({ presentation: presentationFixture(), sourceChatId: 'chat-1' });
  assert.strictEqual(saved.created, true);
  assert.strictEqual(saved.title, 'Sales');
  const list = await store.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].refreshable, true);
  assert.deepStrictEqual(list[0].kpis, [{ label: 'Revenue', format: 'currency', currency: undefined, value: 1200 }]);
  assert.strictEqual(list[0].presentation, undefined, 'the list carries no datasets');
  const got = await store.get(saved.id);
  assert.strictEqual(got.presentation.datasets.by_month.rows.length, 2);
  assert.strictEqual(await store.findBySource(presentationFixture()), saved.id);
  const renamed = await store.rename(saved.id, 'Revenue review');
  assert.strictEqual(renamed.title, 'Revenue review');
  assert.strictEqual(renamed.presentation.title, 'Revenue review');
  await assert.rejects(store.rename(saved.id, '  '), /needs a name/);
  assert.deepStrictEqual(await store.remove(saved.id), { removed: true });
  assert.strictEqual((await store.list()).length, 0);
  await assert.rejects(store.get(saved.id), /no longer exists/);
});

test('saving the same chat dashboard twice updates one row', async () => {
  const store = createDashboardStore({ db: memDb(), refresh: async (p) => p });
  const a = await store.save({ presentation: presentationFixture() });
  const b = await store.save({ presentation: presentationFixture({ title: 'Sales v2' }) });
  assert.strictEqual(b.created, false);
  assert.strictEqual(a.id, b.id);
  const list = await store.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].title, 'Sales v2');
  // An older presentation with no id is keyed by when it was made and its title.
  assert.strictEqual(sourceKey({ createdAt: 'T', title: 'X' }), 'T|X');
});

test('column names NeDB would refuse (dots, $) survive a save', async () => {
  const store = createDashboardStore({ db: memDb(), refresh: async (p) => p });
  const odd = skill.normalizeDatasets([{ name: 'odd', rows: [{ 'dbo.orders': 1, $amount: 2 }] }]);
  const saved = await store.save({ presentation: presentationFixture({ datasets: { odd: odd[0] } }) });
  const got = await store.get(saved.id);
  assert.deepStrictEqual(got.presentation.datasets.odd.rows[0], { 'dbo.orders': 1, $amount: 2 });
});

test('refresh stores the new datasets; two clicks run the analysis once', async () => {
  let runs = 0;
  const store = createDashboardStore({
    db: memDb(),
    refresh: async (p) => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { ...p, datasets: { by_month: { name: 'by_month', columns: [], rows: [{ revenue: 7 }] } }, refreshedAt: new Date().toISOString() };
    },
  });
  const saved = await store.save({ presentation: presentationFixture() });
  const [r1, r2] = await Promise.all([store.refresh(saved.id), store.refresh(saved.id)]);
  assert.strictEqual(runs, 1);
  assert.strictEqual(r1, r2);
  const got = await store.get(saved.id);
  assert.strictEqual(got.presentation.datasets.by_month.rows[0].revenue, 7);
  assert.notStrictEqual(got.refreshedAt, '2026-01-01T00:00:00.000Z');
});

test('save refuses something that is not a dashboard', async () => {
  const store = createDashboardStore({ db: memDb(), refresh: async (p) => p });
  await assert.rejects(store.save({ presentation: { title: 'x' } }), /Not a dashboard/);
});

// ── Only approved code is re-run ───────────────────────────────────────────

test('the signer accepts approved code and rejects changed or unsigned code', () => {
  const dir = tmp();
  const signer = createSigner(path.join(dir, 'k'));
  const p = signPresentation(presentationFixture(), signer);
  assert.ok(signer.verify(p.analysis.code, p.analysis.signature));
  assert.ok(!signer.verify(`${p.analysis.code} // changed`, p.analysis.signature));
  assert.ok(!signer.verify(p.analysis.code, undefined));
  assert.ok(!signer.verify(p.analysis.code, 'zz'));
  // The key persists, so a dashboard still refreshes after the app restarts.
  const again = createSigner(path.join(dir, 'k'));
  assert.ok(again.verify(p.analysis.code, p.analysis.signature));
  assert.strictEqual((fs.statSync(path.join(dir, 'k')).mode & 0o777), 0o600);
});

test('guardedRefresh never runs unsigned or edited code', async () => {
  const signer = createSigner(path.join(tmp(), 'k'));
  let ran = 0;
  const refresh = guardedRefresh(async (p) => { ran += 1; return p; }, signer);
  assert.throws(() => refresh(presentationFixture()), /not approved on this computer/);
  const signed = signPresentation(presentationFixture(), signer);
  const edited = { ...signed, analysis: { ...signed.analysis, code: 'async function transform(){ require("fs") }' } };
  assert.throws(() => refresh(edited), /not approved/);
  assert.throws(() => refresh({ ...signed, analysis: null }), /no saved analysis/);
  assert.strictEqual(ran, 0);
  await refresh(signed);
  assert.strictEqual(ran, 1);
});

test('IPC: refreshing an unsigned chat dashboard fails without running anything', async () => {
  const handlers = {};
  const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
  const signer = createSigner(path.join(tmp(), 'k'));
  let ran = 0;
  const db = memDb();
  registerDashboards({
    ipcMain, getDb: () => db, signer,
    refreshPresentation: async (p) => { ran += 1; return { ...p, refreshedAt: 'now' }; },
  });
  const bad = await handlers['dashboards:refresh-presentation']({}, { presentation: presentationFixture() });
  assert.strictEqual(bad.success, false);
  assert.strictEqual(ran, 0);
  const good = await handlers['dashboards:refresh-presentation']({}, { presentation: signPresentation(presentationFixture(), signer) });
  assert.strictEqual(good.success, true);
  assert.strictEqual(good.presentation.refreshedAt, 'now');
  // Saved dashboards go through the same check.
  const saved = await handlers['dashboards:save']({}, { presentation: presentationFixture({ id: 'unsigned' }) });
  const r = await handlers['dashboards:refresh']({}, { id: saved.dashboard.id });
  assert.strictEqual(r.success, false);
  assert.match(r.message, /not approved/);
  const list = await handlers['dashboards:list']({}, {});
  assert.strictEqual(list.dashboards.length, 1);
  const del = await handlers['dashboards:delete']({}, { id: saved.dashboard.id });
  assert.deepStrictEqual(del, { success: true, removed: true });
});

// ── Renderer data shaping (src/…/presentationData.js, plain ESM) ──────────

async function loadData() {
  const src = fs.readFileSync(path.join(__dirname, '../../src/components/Chat/Presentation/presentationData.js'), 'utf8');
  const file = path.join(tmp(), 'presentationData.mjs');
  fs.writeFileSync(file, src);
  return import(file);
}

test('waterfall steps float from the running total', async () => {
  const d = await loadData();
  const steps = d.waterfallSteps({ x: 'step', y: ['change'], sort: 'none' }, { rows: [{ step: 'Start', change: 100 }, { step: 'Refunds', change: -30 }, { step: 'New', change: 50 }] });
  assert.deepStrictEqual(steps.map((s) => [s.from, s.to]), [[0, 100], [100, 70], [70, 120]]);
});

test('histogram bins count every value once', async () => {
  const d = await loadData();
  const values = Array.from({ length: 100 }, (_, i) => i);
  const bins = d.histogramBins([...values, null, 'x']);
  assert.strictEqual(bins.reduce((s, b) => s + b.count, 0), 100);
  assert.strictEqual(bins.length, 10);
  assert.deepStrictEqual(d.histogramBins([]), []);
  assert.strictEqual(d.histogramBins([5, 5, 5])[0].count, 3);
});

test('treemap rectangles fill the box without overlapping', async () => {
  const d = await loadData();
  const items = [60, 30, 20, 10, 6, 4, 0, -3].map((value, i) => ({ label: `p${i}`, value }));
  const boxes = d.squarify(items, 400, 200);
  assert.strictEqual(boxes.length, 6, 'zero and negative parts are left out');
  const area = boxes.reduce((s, b) => s + b.w * b.h, 0);
  assert.ok(Math.abs(area - 400 * 200) < 1, 'areas add up to the box');
  for (const b of boxes) {
    assert.ok(b.x >= -0.01 && b.y >= -0.01 && b.x + b.w <= 400.01 && b.y + b.h <= 200.01, 'inside the box');
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]; const b = boxes[j];
      const overlap = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
        * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      assert.ok(overlap < 0.01, `${a.label} and ${b.label} do not overlap`);
    }
  }
  // Each part's area matches its share.
  const big = boxes.find((b) => b.label === 'p0');
  assert.ok(Math.abs(big.w * big.h - (60 / 130) * 80000) < 1);
});

test('KPI change respects which direction is good', async () => {
  const d = await loadData();
  const rows = [{ cost: 80, cost_prev: 100 }];
  const down = d.kpiDelta({ column: 'cost', compare: 'cost_prev', agg: 'first', goodWhen: 'down' }, rows);
  assert.strictEqual(Math.round(down.pct), -20);
  assert.strictEqual(down.good, true);
  const up = d.kpiDelta({ column: 'cost', compare: 'cost_prev', agg: 'first', goodWhen: 'up' }, rows);
  assert.strictEqual(up.good, false);
  assert.strictEqual(d.kpiDelta({ column: 'cost', compare: null }, rows), null);
  assert.strictEqual(d.kpiDelta({ column: 'cost', compare: 'z', agg: 'first' }, [{ cost: 1, z: 0 }]), null, 'no divide by zero');
});

test('heatmap cells sum by row and column', async () => {
  const d = await loadData();
  const g = d.heatmapGrid({ x: 'hour', series: 'day', y: ['n'] }, { rows: [
    { day: 'Mon', hour: 9, n: 2 }, { day: 'Mon', hour: 9, n: 3 }, { day: 'Tue', hour: 10, n: 1 },
  ] });
  assert.deepStrictEqual(g.cols, [9, 10]);
  assert.deepStrictEqual(g.rows, ['Mon', 'Tue']);
  assert.strictEqual(g.cells.get('Mon\u00009'), 5);
  assert.strictEqual(g.max, 5);
  assert.strictEqual(g.min, 1);
  assert.ok(g.scaleMax <= g.max);
});

// ── The code is written against the real schema ───────────────────────────

test('the brief names a connection and files: their columns and sample rows are looked up', async () => {
  const { _schemaForBrief } = require('../../public/chat/chatAssistant');
  const asked = [];
  const helpers = {
    connections: [{ name: 'Sample_data', dbType: 'duckdb' }, { name: 'warehouse', dbType: 'postgres' }],
    getTables: async (c) => { asked.push(`tables:${c}`); return ['recent_orders', 'stores', 'products', 'customers', 'employees', 'transactions', 'big_table']; },
    getColumns: async (c, t) => [{ name: 'order_ts', type: 'TIMESTAMP' }, { column_name: 'status', data_type: 'VARCHAR' }].map((x) => ({ ...x, t })),
    runQuery: async (c, q) => { asked.push(q); return [{ order_ts: '2026-11-24 10:00:00', status: 'refunded' }]; },
  };
  const schema = await _schemaForBrief(helpers, 'Weekly review from recent_orders.csv in the Sample_data folder; store names are in stores.csv');
  assert.deepStrictEqual(schema.map((s) => s.table), ['recent_orders', 'stores']);
  assert.deepStrictEqual(schema[0].columns, ['order_ts (TIMESTAMP)', 'status (VARCHAR)']);
  assert.strictEqual(schema[0].sample[0].status, 'refunded');
  assert.ok(!asked.includes('tables:warehouse'), 'a connection the brief does not name is not read');
  assert.ok(asked.some((q) => /SELECT \* FROM "recent_orders" LIMIT 3/.test(q)));
  assert.deepStrictEqual(await _schemaForBrief(helpers, 'no connection named here'), []);
});

test('the analysis brief carries the schema, or tells the code to look it up', () => {
  const withSchema = skill.buildAnalysisRequest({
    request: 'r', answers: 'a',
    schema: [{ connection: 'Sample_data', table: 'recent_orders', columns: ['order_ts (TIMESTAMP)'], sample: [{ status: 'refunded', n: 10n }] }],
  });
  assert.match(withSchema, /Use these EXACT table and column names/);
  assert.match(withSchema, /Sample_data → recent_orders/);
  assert.match(withSchema, /order_ts \(TIMESTAMP\)/);
  assert.match(withSchema, /"status":"refunded","n":10/);
  const without = skill.buildAnalysisRequest({ request: 'r', answers: 'a' });
  assert.match(without, /ctx\.getColumns/);
  assert.match(without, /Never guess a column name/);
});

test('ratio values show as percents, and repeated categories are summed into one bar', async () => {
  const d = await loadData();
  assert.strictEqual(d.formatValue(0.0924, 'ratio'), '9.2%');
  assert.strictEqual(d.formatCompact(0.5, 'ratio'), '50%');
  const { labels, series } = d.chartSeries({ x: 'store', y: ['revenue'], sort: 'none', limit: null },
    { rows: [{ store: 'A', channel: 'Web', revenue: 1 }, { store: 'A', channel: 'App', revenue: 2 }, { store: 'B', channel: 'Web', revenue: 5 }] });
  assert.deepStrictEqual(labels, ['A', 'B']);
  assert.deepStrictEqual(series[0].values, [3, 5]);
  const v = cleanVisual({ type: 'bar', dataset: 'kpi_totals', y: ['revenue'], format: 'ratio' }, byName);
  assert.strictEqual(v.format, 'ratio');
});

// ── list_dashboards / get_dashboard (chat and MCP) ─────────────────────────

test('list_dashboards finds saved and chat-only dashboards; get_dashboard returns numbers, text and code', async () => {
  const { listDashboards, getDashboard } = require('../../public/dashboards/lookup');
  const dashboards = memDb();
  const chats = memDb();
  const getDb = (name) => (name === 'dashboards' ? dashboards : chats);
  const store = createDashboardStore({ db: dashboards, refresh: async (p) => p });
  const saved = await store.save({ presentation: presentationFixture({ id: 'p-saved', title: 'Saved one',
    kpis: [{ label: 'Revenue', dataset: 'kpi_totals', column: 'revenue', compare: 'revenue_previous', agg: 'first', format: 'currency' }] }) });
  await chats.insertAsync({ id: 'c1', title: 'Chat about stores', messages: [
    { role: 'user', text: 'hi' },
    { role: 'assistant', presentation: presentationFixture({ id: 'p-chat', title: 'Chat only' }) },
    { role: 'assistant', presentation: presentationFixture({ id: 'p-saved', title: 'Saved one' }) },
  ] });
  const list = await listDashboards(getDb);
  assert.deepStrictEqual(list.saved.map((d) => [d.id, d.title]), [[saved.id, 'Saved one']]);
  assert.deepStrictEqual(list.inChats.map((d) => [d.id, d.title, d.chat]), [['p-chat', 'Chat only', 'Chat about stores']],
    'a chat dashboard that is also saved is listed once');
  assert.ok(!JSON.stringify(list).includes('1200'), 'the list carries no values');

  const full = await getDashboard(getDb, { id: saved.id, rows: 1 });
  assert.strictEqual(full.saved, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(full.kpis[0])), { label: 'Revenue', value: 1200, format: 'currency', changePct: 20 });
  assert.strictEqual(full.datasets.find((d) => d.name === 'by_month').rows.length, 1);
  assert.strictEqual(full.datasets.find((d) => d.name === 'by_month').truncated, true);
  assert.match(full.analysisCode, /transform/);
  assert.strictEqual((await getDashboard(getDb, { id: 'p-saved' })).savedId, saved.id, 'the chat id finds the saved copy');
  const chatOnly = await getDashboard(getDb, { id: 'p-chat' });
  assert.strictEqual(chatOnly.saved, false);
  assert.strictEqual(chatOnly.chat, 'Chat about stores');
  await assert.rejects(getDashboard(getDb, { id: 'nope' }), /list_dashboards/);
  await assert.rejects(getDashboard(getDb, {}), /id is required/);
});

test('the chat and MCP both offer the dashboard lookups, MCP gating values behind data access', async () => {
  const { MAIN_SCHEMAS } = require('../../public/chat/toolSchemas');
  assert.ok(MAIN_SCHEMAS.some((s) => s.name === 'list_dashboards'));
  assert.ok(MAIN_SCHEMAS.some((s) => s.name === 'get_dashboard'));
  const { runLookup } = require('../../public/chat/chatAssistant');
  const getDb = () => memDb();
  assert.deepStrictEqual((await runLookup('list_dashboards', { helpers: {}, getDb })).saved, []);
  const mcp = require('../../public/mcp');
  const tools = mcp._test.allTools();
  assert.strictEqual(tools.find((t) => t.name === 'list_dashboards').level, 'schema');
  assert.strictEqual(tools.find((t) => t.name === 'get_dashboard').level, 'data');
});

// ── Refresh rewrites the text from the new numbers ─────────────────────────

test('refresh rewrites the prose with AI when the numbers change, and keeps the layout', async () => {
  const before = presentationFixture({
    summary: 'Revenue was $1,200.',
    sections: [{ heading: 'Old heading', narrative: 'Old text $1,200', insights: ['old'], visuals: [{ type: 'line', title: 'Trend', dataset: 'by_month', x: 'month', y: ['revenue'] }] }],
  });
  let prompt = null;
  const helpers = {
    pluginManager: { getSkill: () => jsSkill },
    callAI: async (p) => { prompt = p; return JSON.stringify({ summary: 'Revenue is now $999.', sections: [{ heading: 'New heading', narrative: 'New text $999', insights: ['new'] }] }); },
  };
  const run = async () => [{ name: 'by_month', rows: [{ month: '2026-11', revenue: 999 }] }];
  const after = await skill.refreshPresentation(before, run, { rewrite: (p) => skill.rewriteText({ presentation: p, helpers }) });
  assert.match(prompt, /"revenue":999/, 'the AI sees the new numbers');
  assert.match(prompt, /current_heading/);
  assert.strictEqual(after.summary, 'Revenue is now $999.');
  assert.strictEqual(after.sections[0].heading, 'New heading');
  assert.deepStrictEqual(after.sections[0].visuals, before.sections[0].visuals, 'charts untouched');
  assert.strictEqual(after.textStale, false);
  assert.ok(after.textWrittenAt);
  assert.strictEqual(after.analysis.code, before.analysis.code);
});

test('without an AI provider, or if it fails, the old text stays and is marked older', async () => {
  const before = presentationFixture({ summary: 'Old.' });
  const run = async () => [{ name: 'by_month', rows: [{ month: '2026-11', revenue: 5 }] }];
  const none = await skill.refreshPresentation(before, run, {});
  assert.strictEqual(none.textStale, true);
  assert.strictEqual(none.summary, 'Old.');
  const failed = await skill.refreshPresentation(before, run, { rewrite: async () => { throw new Error('No API key for OpenAI'); } });
  assert.strictEqual(failed.textStale, true);
  assert.match(failed.textError, /No API key/);
  // Same numbers, text already current: no AI call at all.
  let calls = 0;
  await skill.refreshPresentation({ ...before, textStale: false }, async () => DS, { rewrite: async (p) => { calls += 1; return p; } });
  assert.strictEqual(calls, 0);
});

test('the writer keeps labels neutral and leaves findings to the rewritable text', () => {
  const prompt = buildWriterPrompt({ request: 'x', answers: 'y', datasets });
  assert.match(prompt, /NEUTRAL LABELS/);
  assert.match(prompt, /rewritten from the new numbers/);
});
