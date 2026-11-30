/**
 * Presentation Skill Plugin for Ternlux
 *
 * Builds a dashboard-style presentation from the user's data, in the main chat
 * only (category 'chat' — the transformer / join builders never see it). The
 * chat assistant's build_dashboard tool drives three stages:
 *
 *   1. clarify  — one AI call turns the brief + connection catalogue into a few
 *                 questions for the user. Always asked before any code is written.
 *   2. analyse  — with the user's answers, the javascript-executor skill writes
 *                 ONE transform(records, ctx) function that returns named
 *                 datasets. Same prompt, same ctx, same approval gate as
 *                 run_javascript — this skill only supplies the brief and the
 *                 return shape.
 *   3. write    — after the user approves and the function runs, one AI call
 *                 turns the datasets into the presentation: title, summary, KPIs
 *                 and sections of narrative + visuals. Visuals point at datasets
 *                 by name, so every number on a chart comes from the data, never
 *                 from the model.
 *
 * The javascript-executor skill is reached at run time through
 * helpers.pluginManager — a plugin imports nothing from outside its own folder.
 */

const JS_SKILL_ID = 'javascript-executor';

// Guidance, not limits. Nothing here truncates a presentation — the writer is
// told what a typical one looks like and may go past it when the brief needs to.
const TYPICAL_SECTIONS = '4–8';
const TYPICAL_VISUALS_PER_SECTION = '1–3';
// How many rows of each dataset the WRITER sees. Prompt size only: the full rows
// are kept and charted.
const WRITER_SAMPLE_ROWS = 50;

const VISUAL_TYPES = [
  'bar', 'hbar', 'stacked_bar', 'line', 'area', 'pie', 'doughnut', 'scatter', 'table',
  'funnel', 'waterfall', 'heatmap', 'leaderboard', 'segmented_bar', 'treemap',
  'dumbbell', 'goal', 'small_multiples', 'histogram', 'key_values',
];
// Visuals that cannot draw without a `series` column, or without two measures.
const NEEDS_SERIES = new Set(['heatmap', 'small_multiples']);
const NEEDS_TWO_Y = new Set(['dumbbell', 'goal']);
const FORMATS = ['number', 'integer', 'currency', 'percent', 'ratio'];
const AGGS = ['sum', 'avg', 'min', 'max', 'count', 'first', 'last'];

module.exports = {
  type: 'skill',
  id: 'presentation',
  name: 'Presentation',
  category: 'chat',
  icon: './icon.svg',

  getDescription: () => ({
    name: 'Presentation',
    description: 'Analyse saved data and present it as a full-screen dashboard of KPIs, charts and written findings.',
    capabilities: [
      'Asks clarifying questions before writing any code',
      'One AI-written analysis function over any saved connection (javascript-executor ctx)',
      'Dashboard of KPIs (with change, sparkline and target) and 20 visual types',
      'Refresh re-runs the approved analysis on current data',
      'Written executive summary and per-section findings',
      'Present mode and PDF export',
    ],
    inputFormat: 'A plain-English brief from the main chat',
    outputFormat: 'Presentation JSON rendered by the chat as a dashboard',
    executionEnvironment: 'local (Electron main process)',
  }),

  // A chat skill has no node to execute. Present so the plugin interface is met.
  execute: async () => ({
    success: false,
    message: 'The presentation skill runs from the chat assistant (build_dashboard), not from a workflow node.',
  }),

  getJsSkill,
  askClarifyingQuestions,
  buildAnalysisRequest,
  normalizeDatasets,
  writePresentation,
  refreshPresentation,
  rewriteText,
  summarizeForModel,
  _test: { cleanVisual, cleanKpi, buildWriterPrompt, buildRewritePrompt, schemaBlock, VISUAL_TYPES },

  metadata: {
    displayName: 'Presentation',
    description: 'Builds dashboard presentations from your data in the main chat',
    version: '1.0.0',
    author: 'Ternlux',
    requires: [JS_SKILL_ID],
  },
};

function getJsSkill(helpers) {
  const skill = helpers?.pluginManager?.getSkill?.(JS_SKILL_ID);
  if (!skill || typeof skill.buildChatFunctionPrompt !== 'function'
      || typeof skill.runTransformFunction !== 'function') {
    throw new Error('The presentation skill needs the javascript-executor skill, which is not available.');
  }
  return skill;
}

// ── Stage 1: clarify ───────────────────────────────────────────────────────

/**
 * Ask the AI what it needs to know before writing the analysis. Returns
 * { questions: string[] } — always at least one, so the user always has a say
 * before code is written.
 */
async function askClarifyingQuestions({ request, conversation = '', connections, helpers }) {
  const js = getJsSkill(helpers);
  const prompt = `You are planning a data presentation (an analytical dashboard report) in Ternlux.
Before any analysis code is written, ask the user what you need to know to make it right.

The user's brief: "${request}"

# The conversation so far

${conversation || '(this is the first message)'}

# Saved connections the analysis can read

${js.connectionCatalogText(connections)}

Ask 1–5 short, concrete questions. Never ask what the conversation already
answers — earlier answers (data sources, metrics, audience, time range) still
hold. When this changes a presentation made earlier in the conversation, it
replaces that one: ask only about the change, and if nothing is open, ask one
question confirming what you will build. Otherwise cover what the brief and
the list above leave open, for example:
- which connection / table(s) hold the data, when more than one could
- the audience and the decision the presentation supports
- the headline metrics, and how they are defined
- the time range and granularity (day / week / month)
- the breakdowns that matter (region, product, segment...)
Where a sensible default exists, propose it in the question so the user can just
confirm ("Monthly for the last 12 months?").

Return JSON only, no markdown:
{ "questions": ["...", "..."] }`;

  const raw = await helpers.callAI(prompt, { maxTokens: 1024 });
  let questions = [];
  try {
    const parsed = js.parseJson(raw);
    questions = (Array.isArray(parsed?.questions) ? parsed.questions : [])
      .map((q) => String(q || '').trim())
      .filter(Boolean);
  } catch (_) { /* fall through to the default question */ }
  if (questions.length === 0) {
    questions = ['What should this presentation focus on — which data, which metrics, and over what time range?'];
  }
  return { questions };
}

// ── Stage 2: analyse ───────────────────────────────────────────────────────

/**
 * The `userRequest` handed to javascript-executor's buildChatFunctionPrompt. The
 * rest of that prompt (connections, ctx helpers, credentials, read-only rules,
 * response format) is the JS skill's own; this only says what to compute and
 * what shape to return.
 */
function schemaBlock(schema) {
  if (!Array.isArray(schema) || !schema.length) {
    return `No schema was looked up for this brief. Before relying on a column, read it with
ctx.getColumns(connection, table); if a column the brief needs is missing, throw an Error
that lists the columns that do exist. Never guess a column name or a status value.`;
  }
  const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? Number(x) : x));
  return `The tables this brief names, read just now. Use these EXACT table and column names
and the value formats the samples show (status words, date formats). Never guess a name
that is not listed; if the brief needs something these tables do not have, throw an Error
saying what is missing.

${schema.map((s) => [
    `## ${s.connection} → ${s.table}`,
    s.error ? s.error : `columns: ${s.columns.join(', ') || '(none)'}`,
    s.sample && s.sample.length ? `sample rows: ${json(s.sample)}` : null,
  ].filter(Boolean).join('\n')).join('\n\n')}`;
}

function buildAnalysisRequest({ request, answers, conversation = '', schema = [] }) {
  return `Compute the data behind an analytical presentation (a dashboard report).

# Schema

${schemaBlock(schema)}


Presentation brief: ${request}

The user's answers to the clarifying questions:
${answers}

The conversation before this request (earlier answers still hold; when the brief
changes an earlier presentation, compute everything the new version shows, not
only the change):
${conversation || '(none)'}

RETURN SHAPE — this replaces the "rows" wording further down. Return an ARRAY OF
DATASETS, one per thing the presentation will show:

  return [
    { name: 'kpi_totals', description: 'Headline totals for 2025', rows: [{ revenue: 1250000, orders: 8421, customers: 1903 }] },
    { name: 'revenue_by_month', description: 'Revenue per month, 2025', rows: [{ month: '2025-01', revenue: 98000 }, ...] },
    { name: 'revenue_by_region', description: 'Revenue by region', rows: [{ region: 'EMEA', revenue: 410000 }, ...] },
  ];

- name: unique snake_case. description: one line saying exactly what the rows are.
- rows: flat objects with the same keys; values are numbers, strings or ISO dates.
  Numbers must be numbers, not strings.
- Aggregate in the query. Each dataset is chart-sized — a total, a trend, a
  breakdown, a top-N — not a raw table. Tens of rows is typical; a few hundred at most.
- A one-row dataset of totals is what headline KPIs are read from.
- Time series: one row per period, sorted by period.
- Comparing several series (e.g. revenue per region per month) can be long format
  (month, region, revenue) — the chart pivots it.
- One dataset per chart. A breakdown "by store and by channel" is two datasets
  (one by store, one by channel), not one store × channel cross-tab — a chart
  needs one row per bar or point. Comparing periods side by side is one row per
  category with a column per period (store, revenue_this_week, revenue_last_week).
- Rates and shares: return them as 0–1 fractions and name them so (refund_rate).
- Always add a one-row dataset named data_coverage for the main table: its
  earliest and latest date/timestamp and its row count (first_date, last_date,
  row_count). A window that falls outside the data then reads as "the data ends
  on …", not as a real zero.
- Typically 4–10 datasets. Compute what the brief and answers ask for, plus what
  a reader would need to understand it (totals, trend, main breakdowns).
- Do not catch errors to return empty datasets — let a failing query throw.

DATES ARE RELATIVE TO THE RUN. The user can press Refresh to run this same
function again later, so it must produce today's numbers every time:
- Compute every time window from the current date at run time — in SQL with the
  database's own CURRENT_DATE / NOW() / GETDATE() / date_trunc, or in JavaScript
  with new Date(). "Last 12 months" means the 12 months before the day it runs.
- Never write today's date, this year, or a period's end as a literal
  ('2025-06-30', 2025, "WHERE month <= '2025-05'").
- Use fixed literal dates only when the user asked for a fixed period ("2024
  only", "Q1 2023"); those stay fixed on every refresh.
- Descriptions say the window in relative words too ("Revenue per month, last
  12 months"), not as dates.
- For a change-vs-previous figure, compute both periods in the same run (e.g. a
  totals row with revenue and revenue_previous) so a refresh moves both.

PERIODS AND SQL THAT RUNS FIRST TIME. The code is approved once and cannot be
tried out beforehand, so keep every query plain:
- Periods can overlap ("this week to date", "same weekdays last week", "last week
  in full"). Compute each period on its own — SUM(...) FILTER (WHERE ...) per
  period, or one SELECT per period joined with UNION ALL. Never label rows with a
  CASE that puts each row in only one period: overlapping periods lose rows.
- Work out the window bounds first, as constants: either compute them in
  JavaScript (new Date()) and put them in the SQL as timestamp literals, or use a
  one-row CTE joined with CROSS JOIN and filter in WHERE. No correlated or
  LATERAL joins, and no LEFT JOIN whose ON clause refers to another FROM item.
- To fill missing days, build the day list in its own CTE (generate_series(...)
  AS g(day)) and LEFT JOIN the per-day totals CTE to it on the day column only.
- Run a SQL dialect the connection supports (DuckDB for local files and folders).
- In the JSON response, "targetColumns" is [{"name":"name"},{"name":"description"},{"name":"rows"}].`;
}

// Plain JSON values only: the presentation is saved with the chat and crosses IPC.
function cleanValue(v) {
  if (v == null) return null;
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (ArrayBuffer.isView(v)) return null; // vectors and buffers are not chartable
  try { return JSON.stringify(v); } catch (_) { return String(v); }
}

function columnType(rows, key) {
  let seen = false;
  for (const r of rows) {
    const v = r[key];
    if (v == null || v === '') continue;
    seen = true;
    if (typeof v !== 'number') {
      return (typeof v === 'string' && /^\d{4}-\d{2}(-\d{2})?([T ].*)?$/.test(v)) ? 'date' : 'string';
    }
  }
  return seen ? 'number' : 'string';
}

/**
 * The analysis function's output as [{ name, description, columns, rows }].
 * A function that returned plain rows instead of datasets becomes one dataset
 * named "result", so a near-miss on the shape still produces a presentation.
 */
function normalizeDatasets(output) {
  const list = Array.isArray(output) ? output : [output];
  const looksLikeDatasets = list.length > 0
    && list.every((d) => d && typeof d === 'object' && Array.isArray(d.rows));
  const raw = looksLikeDatasets ? list : [{ name: 'result', description: 'Analysis result', rows: list }];

  const used = new Set();
  return raw.map((d, i) => {
    let name = String(d.name || `dataset_${i + 1}`).trim().replace(/\s+/g, '_');
    while (used.has(name)) name = `${name}_${i + 1}`;
    used.add(name);
    const rows = (d.rows || [])
      .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
      .map((r) => {
        const out = {};
        for (const [k, v] of Object.entries(r)) out[k] = cleanValue(v);
        return out;
      });
    const keys = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
    return {
      name,
      description: String(d.description || '').trim(),
      columns: keys.map((k) => ({ name: k, type: columnType(rows, k) })),
      rows,
    };
  });
}

// ── Stage 3: write ─────────────────────────────────────────────────────────

function numericStats(ds) {
  const out = {};
  for (const c of ds.columns) {
    if (c.type !== 'number') continue;
    const vals = ds.rows.map((r) => r[c.name]).filter((v) => typeof v === 'number');
    if (!vals.length) continue;
    const sum = vals.reduce((a, b) => a + b, 0);
    out[c.name] = { min: Math.min(...vals), max: Math.max(...vals), sum, avg: sum / vals.length };
  }
  return out;
}

function datasetBlock(ds) {
  const shown = ds.rows.slice(0, WRITER_SAMPLE_ROWS);
  return [
    `## ${ds.name} — ${ds.description || '(no description)'}`,
    `rows: ${ds.rows.length}${ds.rows.length > shown.length ? ` (first ${shown.length} shown)` : ''}`,
    `columns: ${ds.columns.map((c) => `${c.name} (${c.type})`).join(', ') || '(none)'}`,
    `numeric stats over ALL rows: ${JSON.stringify(numericStats(ds))}`,
    `rows: ${JSON.stringify(shown)}`,
  ].join('\n');
}

function buildWriterPrompt({ request, answers, conversation = '', datasets }) {
  return `You are a senior data analyst writing a dashboard presentation in Ternlux, like a
Tableau story or a business report. The analysis has already run; its datasets are below.

Brief: "${request}"
The user's answers to clarifying questions:
${answers}
The conversation before this request:
${conversation || '(none)'}

# Datasets

${datasets.map(datasetBlock).join('\n\n')}

# How to write it

- Every claim and number in the text must come from the datasets above. If the
  data cannot answer part of the brief (an empty dataset, a missing breakdown),
  say so plainly in that section — never invent figures.
- When a period comes back empty or zero and data_coverage shows the data ends
  before (or starts after) that period, say that in the summary and the section:
  "The file's latest transaction is …, so last week has no data" — not "sales
  were zero".
- Lead with the finding, not the method: "EMEA grew 18% and now leads revenue",
  not "This chart shows revenue by region".
- Typically ${TYPICAL_SECTIONS} sections with ${TYPICAL_VISUALS_PER_SECTION} visuals each. Use more when
  the brief and the data genuinely call for it, fewer when they do not.
- Charts draw their numbers from the dataset you name — you choose the columns,
  never the values.
- Refresh re-runs the analysis on newer data. The summary, section headings,
  narratives and insights are then rewritten from the new numbers; everything
  else stays as written. So the title, subtitle, KPI labels and notes, and visual
  titles and subtitles are NEUTRAL LABELS: they name what is shown, never a
  figure, a leader, a direction or a date ("Revenue by store, this week vs last
  week" — not "ST-004 leads", "Revenue fell 22%" or "ending November 25"). A
  fixed period the user asked for ("2024 only") may be named anywhere.
- Section headings carry the finding ("ST-004 drives most of the drop") and are
  rewritten on refresh; they still never contain a calendar date.

# Visual rules

- type: ${VISUAL_TYPES.join(' | ')}
    bar / hbar   — compare categories (hbar for long labels or ranked lists)
    stacked_bar  — part-to-whole across categories (needs "series" or 2+ y)
    line / area  — change over time (x is the period column)
    pie / doughnut — share of a whole, at most 6 slices; otherwise use bar
    scatter      — relationship between two numeric columns
    table        — exact values, detail lists
    funnel       — ordered stages and how many reach each (x stage, y count); shows
                   the step-to-step conversion
    waterfall    — how a start value becomes an end value through + / − changes
                   (x step, y signed change; rows in order)
    heatmap      — a value across two categories, e.g. weekday × hour or cohort ×
                   month (x one category, series the other, y the value)
    leaderboard  — a ranked top-N list with inline bars (x name, y value)
    segmented_bar — one 100% bar of what a total is made of (x part, y value)
    treemap      — share of a whole with many parts (x part, y value, up to ~30)
    dumbbell     — before vs after per category (x category, y [before, after])
    goal         — progress toward a target per row (x name, y [actual, target])
    small_multiples — one small line chart per series value, same scale (x period,
                   series the group, y the value); better than a line with 6+ lines
    histogram    — how a numeric column is distributed (y [the column], x unused);
                   the rows are the raw values, binned when drawn
    key_values   — a few labelled figures from one row (y the columns to show)
- x: the category / period column. y: an array of 1+ numeric columns.
- series (optional): a column whose values become separate series, for long-format
  data (e.g. x "month", y ["revenue"], series "region"). At most 6 series.
- Never mix two measures of different scale on one chart — use two visuals.
- width: "full" | "half" | "third" — a 12-column grid row. Trends usually full or
  half; small breakdowns third.
- format: ${FORMATS.join(' | ')} (percent means the value is already 0–100; ratio
  means a 0–1 fraction, shown as a percent — use it for rates and shares). Add
  "currency": "USD" (ISO code) for money. When columns differ (a table of units
  and revenue), give each its own: "formats": { "units": "integer", "revenue": "currency" }.
- sort: "desc" | "asc" | "none" (by the first y column); limit: top N rows to show.

# KPIs

The headline numbers across the top — usually 3–6. Each is computed from a dataset:
{ "label": "Total revenue", "dataset": "kpi_totals", "column": "revenue",
  "agg": ${AGGS.map((a) => `"${a}"`).join(' | ')}, "format": "currency", "currency": "USD",
  "note": "Last 12 months" }
Optional, when the data has them:
- "compare": "revenue_previous" — a column in the same dataset holding the same
  measure one period earlier; the tile shows the % change. "goodWhen": "up" | "down"
  ("down" for costs, churn, errors).
- "trend": { "dataset": "revenue_by_month", "x": "month", "y": "revenue" } — a
  sparkline under the number.
- "target": 50000 or "targetColumn": "revenue_target" — a progress bar to the target.
Refresh re-runs the analysis on newer data and keeps this text, so the title,
subtitle, KPI labels and notes, section headings and visual titles name periods
relatively ("Last 30 days", "This quarter") and NEVER contain a calendar date,
month name or year taken from the data or from today (not "ending November 25,
2026", not "Mar 2025 peak"). Exact dates belong only in the summary, narrative
and insights, which are dated as written. A fixed period the user asked for
("2024 only") may be named anywhere.

# Response — JSON only, no markdown fences

{
  "title": "Short, specific title",
  "subtitle": "Scope: data source and period",
  "summary": "Executive summary, 2–4 sentences with the key numbers.",
  "kpis": [ ... ],
  "sections": [
    {
      "heading": "The finding, as a headline",
      "narrative": "1–3 short paragraphs separated by blank lines.",
      "insights": ["Short bullet with a number", "..."],
      "visuals": [
        { "type": "line", "title": "Monthly revenue", "subtitle": "2025, USD",
          "dataset": "revenue_by_month", "x": "month", "y": ["revenue"],
          "width": "full", "format": "currency", "currency": "USD" }
      ]
    }
  ]
}`;
}

const pick = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * Make one visual safe to render against the datasets. A visual naming a dataset
 * that does not exist is dropped; columns that do not exist are removed, and a
 * chart left without a numeric column falls back to a table of its dataset.
 * This checks correctness only — it never trims the presentation's size.
 */
function cleanVisual(v, byName) {
  if (!v || typeof v !== 'object') return null;
  const ds = byName.get(v.dataset);
  if (!ds) return null;
  const cols = new Set(ds.columns.map((c) => c.name));
  let type = pick(v.type, VISUAL_TYPES, 'bar');
  // A histogram bins one column and key_values lists one row: neither has an x.
  const noX = type === 'histogram' || type === 'key_values';
  const x = noX ? null
    : cols.has(v.x) ? v.x
      // A goal over a one-row totals dataset has no label column; never take a measure as its x.
      : (ds.columns.find((c) => c.type !== 'number') || (type === 'goal' ? {} : ds.columns[0]) || {}).name || null;
  const y = (Array.isArray(v.y) ? v.y : [v.y]).filter((c) => cols.has(c) && c !== x);
  const series = cols.has(v.series) && v.series !== x ? v.series : null;
  if (type !== 'table' && y.length === 0) type = 'table';
  if (NEEDS_SERIES.has(type) && !series) type = type === 'heatmap' ? 'table' : 'line';
  if (NEEDS_TWO_Y.has(type) && y.length < 2) type = 'hbar';
  return {
    type,
    title: str(v.title) || ds.description || ds.name,
    subtitle: str(v.subtitle),
    dataset: ds.name,
    x,
    y,
    series,
    width: pick(v.width, ['full', 'half', 'third'], 'half'),
    format: pick(v.format, FORMATS, 'number'),
    formats: cleanFormats(v.formats, cols),
    currency: str(v.currency).toUpperCase() || null,
    sort: pick(v.sort, ['asc', 'desc', 'none'], 'none'),
    limit: Number.isFinite(Number(v.limit)) && Number(v.limit) > 0 ? Math.floor(Number(v.limit)) : null,
  };
}

function cleanFormats(formats, cols) {
  if (!formats || typeof formats !== 'object') return null;
  const out = {};
  for (const [col, f] of Object.entries(formats)) if (cols.has(col) && FORMATS.includes(f)) out[col] = f;
  return Object.keys(out).length ? out : null;
}

function cleanKpi(k, byName) {
  if (!k || typeof k !== 'object') return null;
  const ds = byName.get(k.dataset);
  if (!ds || !ds.columns.some((c) => c.name === k.column)) return null;
  return {
    label: str(k.label) || k.column,
    dataset: ds.name,
    column: k.column,
    agg: pick(k.agg, AGGS, 'first'),
    format: pick(k.format, FORMATS, 'number'),
    currency: str(k.currency).toUpperCase() || null,
    note: str(k.note),
    compare: ds.columns.some((c) => c.name === k.compare && c.type === 'number') ? k.compare : null,
    goodWhen: k.goodWhen === 'down' ? 'down' : 'up',
    trend: cleanTrend(k.trend, byName),
    target: Number.isFinite(Number(k.target)) && Number(k.target) > 0 ? Number(k.target) : null,
    targetColumn: ds.columns.some((c) => c.name === k.targetColumn && c.type === 'number') ? k.targetColumn : null,
  };
}

function cleanTrend(t, byName) {
  if (!t || typeof t !== 'object') return null;
  const ds = byName.get(t.dataset);
  if (!ds) return null;
  const has = (c, type) => ds.columns.some((col) => col.name === c && (!type || col.type === type));
  if (!has(t.y, 'number')) return null;
  return { dataset: ds.name, x: has(t.x) ? t.x : null, y: t.y };
}

/**
 * Stage 3. Returns the presentation the chat renders: the writer's layout plus
 * the datasets it points at.
 */
async function writePresentation({ request, answers, conversation = '', datasets, helpers, analysis = null }) {
  const js = getJsSkill(helpers);
  const raw = await helpers.callAI(buildWriterPrompt({ request, answers, conversation, datasets }), { maxTokens: 8192 });
  let parsed;
  try {
    parsed = js.parseJson(raw);
  } catch (err) {
    throw new Error(`The presentation writer returned invalid JSON: ${err.message}`);
  }
  const byName = new Map(datasets.map((d) => [d.name, d]));
  const sections = (Array.isArray(parsed?.sections) ? parsed.sections : [])
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      heading: str(s.heading),
      narrative: str(s.narrative),
      insights: (Array.isArray(s.insights) ? s.insights : []).map(str).filter(Boolean),
      visuals: (Array.isArray(s.visuals) ? s.visuals : []).map((v) => cleanVisual(v, byName)).filter(Boolean),
    }));

  const now = new Date().toISOString();
  return {
    version: 2,
    id: require('crypto').randomUUID(),
    title: str(parsed?.title) || 'Dashboard',
    subtitle: str(parsed?.subtitle),
    summary: str(parsed?.summary),
    kpis: (Array.isArray(parsed?.kpis) ? parsed.kpis : []).map((k) => cleanKpi(k, byName)).filter(Boolean),
    sections,
    datasets: Object.fromEntries(datasets.map((d) => [d.name, d])),
    createdAt: now,
    refreshedAt: now,
    textWrittenAt: now,
    // The function the user approved. Refresh runs exactly this again — the
    // layout above stays, only the datasets are replaced.
    analysis: analysis && typeof analysis.code === 'string'
      ? { code: analysis.code, explanation: str(analysis.explanation), approvedAt: now }
      : null,
  };
}

/**
 * Re-run a presentation's approved analysis and swap in the new datasets. The
 * written layout is kept as it is; a visual whose dataset no longer comes back
 * shows "No data". `run(code)` executes the code read-only and returns its output.
 */
async function refreshPresentation(presentation, run, { rewrite = null } = {}) {
  const code = presentation && presentation.analysis && presentation.analysis.code;
  if (!code) throw new Error('This dashboard has no saved analysis to re-run. Ask the assistant to build it again.');
  const datasets = normalizeDatasets(await run(code));
  const next = Object.fromEntries(datasets.map((d) => [d.name, d]));
  const rowsOf = (all) => JSON.stringify(Object.values(all || {}).map((d) => [d.name, d.rows]));
  const refreshed = {
    ...presentation,
    datasets: next,
    refreshedAt: new Date().toISOString(),
  };
  // The written text (summary, headings, narratives, insights) was written from
  // the earlier numbers. When they changed, the AI rewrites it from the new ones;
  // without an AI provider (or if that call fails) the old text stays and the
  // viewer says it is older than the numbers.
  const changed = rowsOf(presentation.datasets) !== rowsOf(next);
  if (!changed && !presentation.textStale) return { ...refreshed, textStale: false };
  if (!rewrite) return { ...refreshed, textStale: true };
  try {
    return { ...(await rewrite(refreshed)), textStale: false, textError: null };
  } catch (err) {
    return { ...refreshed, textStale: true, textError: String(err && err.message ? err.message : err).slice(0, 160) };
  }
}

/**
 * Rewrite a refreshed dashboard's prose from its current datasets: the summary
 * and each section's heading, narrative and insights. The layout — KPIs, visuals,
 * title, labels — is not touched, so every chart still points where it did.
 */
function buildRewritePrompt(presentation) {
  const datasets = Object.values(presentation.datasets || {});
  const layout = (presentation.sections || []).map((s, i) => ({
    section: i + 1,
    current_heading: s.heading,
    shows: (s.visuals || []).map((v) => `${v.title} (${v.type} of ${v.dataset})`),
  }));
  return `You are updating the written text of an existing data dashboard in Ternlux. Its
analysis was just re-run on newer data; the numbers below are the current ones.
Rewrite the text so every figure, comparison and direction matches THESE datasets.

Dashboard: "${presentation.title}"${presentation.subtitle ? ` — ${presentation.subtitle}` : ''}
KPIs shown: ${(presentation.kpis || []).map((k) => `${k.label} (${k.dataset}.${k.column})`).join('; ') || '(none)'}

# Current datasets

${datasets.map(datasetBlock).join('\n\n')}

# Sections, in order (keep the same number and order)

${JSON.stringify(layout, null, 1)}

# Rules

- Every number and claim must come from the datasets above. Never reuse a figure
  from the old text unless the data still says it. If a section's data is empty,
  say so plainly; if data_coverage shows the data ends before a period, say that.
- Lead with the finding. Same tone and length as a short business report.
- Headings carry the finding but no calendar date. Dates may appear in the
  summary, narrative and insights.

# Response — JSON only, no markdown fences

{
  "summary": "Executive summary, 2–4 sentences with the key numbers.",
  "sections": [ { "heading": "...", "narrative": "1–3 short paragraphs", "insights": ["...", "..."] } ]
}`;
}

async function rewriteText({ presentation, helpers }) {
  const js = getJsSkill(helpers);
  const raw = await helpers.callAI(buildRewritePrompt(presentation), { maxTokens: 4096 });
  const parsed = js.parseJson(raw);
  const out = Array.isArray(parsed && parsed.sections) ? parsed.sections : [];
  if (!str(parsed && parsed.summary) && !out.length) throw new Error('the AI returned no text');
  return {
    ...presentation,
    summary: str(parsed.summary) || presentation.summary,
    sections: (presentation.sections || []).map((s, i) => {
      const t = out[i] && typeof out[i] === 'object' ? out[i] : null;
      if (!t) return s;
      const insights = (Array.isArray(t.insights) ? t.insights : []).map(str).filter(Boolean);
      return {
        ...s,
        heading: str(t.heading) || s.heading,
        narrative: str(t.narrative) || s.narrative,
        insights: insights.length ? insights : s.insights,
      };
    }),
    textWrittenAt: new Date().toISOString(),
  };
}

/**
 * What the main agent sees once the presentation exists. The full presentation
 * goes to the chat bubble; the model gets the outline and the written findings,
 * enough to answer in a sentence or two without re-reading every row.
 */
function summarizeForModel(presentation) {
  return {
    ran: true,
    presentationAttached: true,
    title: presentation.title,
    summary: presentation.summary,
    sections: presentation.sections.map((s) => ({ heading: s.heading, insights: s.insights })),
    datasets: Object.values(presentation.datasets).map((d) => ({ name: d.name, rowCount: d.rows.length })),
    note: 'The dashboard is attached to your answer as a card the user opens full-screen or saves to the '
      + 'Dashboards tab. Call it a dashboard, not a presentation. '
      + 'Answer with a short summary of the headline findings. Do not add "visuals" — the '
      + 'presentation already carries its charts.',
  };
}
