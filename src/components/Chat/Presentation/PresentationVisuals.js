import React, { useEffect, useRef, useState } from 'react';
import { Bar, Line } from 'react-chartjs-2';
import {
  P, SERIES, SERIES_MAX, FONT, hexA,
  formatValue, formatCompact, formatLabel, humanize, chartSeries,
  pairs, waterfallSteps, histogramBins, squarify, heatmapGrid,
} from './presentationData';

// The newer visual types (funnel, waterfall, heatmap, leaderboard, segmented bar,
// treemap, dumbbell, goal, small multiples, histogram, key values). Each returns
// { legend, node } like the charts in PresentationChart.js, and draws only from
// the dataset it names.

const fmt = (v, visual) => formatValue(v, visual.format, visual.currency);
const fmtC = (v, visual) => formatCompact(v, visual.format, visual.currency);
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');

const Scroll = ({ children }) => (
  <div style={{ height: '100%', overflow: 'auto', paddingRight: 2 }}>{children}</div>
);

const RowLabel = ({ children, width = '34%' }) => (
  <span style={{
    width, flexShrink: 0, fontSize: 12, color: P.ink2,
    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
  }}>{children}</span>
);

const Num = ({ children, strong = false, width }) => (
  <span style={{
    fontSize: 12, color: strong ? P.ink : P.ink2, fontWeight: strong ? 600 : 500,
    fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', textAlign: 'right', width, flexShrink: 0,
  }}>{children}</span>
);

const tooltip = {
  backgroundColor: P.surface, titleColor: P.ink, bodyColor: P.ink2, borderColor: P.border, borderWidth: 1,
  padding: 10, cornerRadius: 8, caretSize: 0,
  titleFont: { family: FONT, size: 12, weight: '600' }, bodyFont: { family: FONT, size: 12 },
};
const tick = { color: P.muted, font: { family: FONT, size: 11 } };

// ── Funnel ────────────────────────────────────────────────────────────────

function Funnel({ visual, dataset }) {
  const stages = pairs({ ...visual, sort: 'none' }, dataset);
  const top = stages.length ? Math.max(...stages.map((s) => s.value)) : 0;
  return {
    legend: null,
    node: (
      <Scroll>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {stages.map((s, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <RowLabel width="22%">{formatLabel(s.label)}</RowLabel>
              <div style={{ flex: '1 1 0', minWidth: 0, position: 'relative', height: 26 }}>
                {(() => {
                  const w = top ? Math.max(1.5, (s.value / top) * 100) : 0;
                  return (
                    <div title={`${formatLabel(s.label)}: ${fmt(s.value, visual)}`} style={{
                      position: 'absolute', top: 0, bottom: 0, left: `${(100 - w) / 2}%`, width: `${w}%`,
                      borderRadius: 5, background: hexA(P.accent, Math.max(0.35, 1 - i * 0.11)),
                    }} />
                  );
                })()}
              </div>
              <Num strong width={48}>{fmtC(s.value, visual)}</Num>
              <span title="Share of the stage before" style={{ width: 40, flexShrink: 0, textAlign: 'right', fontSize: 11.5, color: P.muted, fontVariantNumeric: 'tabular-nums' }}>
                {i === 0 ? '' : pct(s.value, stages[i - 1].value)}
              </span>
            </div>
          ))}
          {stages.length > 1 && (
            <div style={{ fontSize: 11.5, color: P.muted, marginTop: 4 }}>
              {pct(stages[stages.length - 1].value, stages[0].value)} of {formatLabel(stages[0].label)} reach {formatLabel(stages[stages.length - 1].label)}
            </div>
          )}
        </div>
      </Scroll>
    ),
  };
}

// ── Waterfall ─────────────────────────────────────────────────────────────

function Waterfall({ visual, dataset, animate }) {
  const steps = waterfallSteps(visual, dataset);
  const end = steps.length ? steps[steps.length - 1].to : 0;
  const labels = [...steps.map((s) => s.label), 'Total'];
  const bars = [...steps.map((s) => [s.from, s.to]), [0, end]];
  const colors = [...steps.map((s) => (s.value >= 0 ? P.up : P.down)), P.accent];
  const data = {
    labels,
    datasets: [{
      label: humanize(visual.y[0]), data: bars, backgroundColor: colors.map((c) => hexA(c, 0.85)),
      borderRadius: 3, borderSkipped: false, maxBarThickness: 34, categoryPercentage: 0.75,
    }],
  };
  const options = {
    responsive: true, maintainAspectRatio: false,
    animation: animate ? { duration: 450 } : false,
    plugins: {
      legend: { display: false },
      tooltip: {
        ...tooltip,
        callbacks: {
          title: (items) => formatLabel(items[0]?.label),
          label: (item) => {
            const i = item.dataIndex;
            return i < steps.length ? ` Change ${steps[i].value >= 0 ? '+' : ''}${fmt(steps[i].value, visual)} → ${fmt(steps[i].to, visual)}`
              : ` Total ${fmt(end, visual)}`;
          },
        },
      },
    },
    scales: {
      x: { grid: { display: false }, border: { color: P.axis }, ticks: { ...tick, maxRotation: 0, autoSkip: true, callback(v) { return formatLabel(this.getLabelForValue(v)); } } },
      y: { grid: { color: P.grid, drawTicks: false }, border: { display: false }, ticks: { ...tick, padding: 8, maxTicksLimit: 6, callback: (v) => fmtC(v, visual) } },
    },
  };
  return {
    legend: [{ label: 'Increase', color: P.up }, { label: 'Decrease', color: P.down }, { label: 'Total', color: P.accent }],
    node: <Bar data={data} options={options} />,
  };
}

// ── Heatmap ───────────────────────────────────────────────────────────────

function Heatmap({ visual, dataset }) {
  const g = heatmapGrid(visual, dataset);
  const cols = g.cols.slice(0, 40);
  const span = (g.scaleMax - g.min) || 1;
  return {
    legend: null,
    node: (
      <Scroll>
        <table style={{ borderCollapse: 'separate', borderSpacing: 3, fontFamily: FONT, fontSize: 11, width: '100%' }}>
          <thead>
            <tr>
              <th />
              {cols.map((c) => (
                <th key={String(c)} style={{ color: P.muted, fontWeight: 500, padding: '0 2px 4px', whiteSpace: 'nowrap', textAlign: 'center' }}>
                  {formatLabel(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {g.rows.slice(0, 40).map((r) => (
              <tr key={String(r)}>
                <td style={{ color: P.ink2, paddingRight: 8, whiteSpace: 'nowrap', maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {formatLabel(r)}
                </td>
                {cols.map((c) => {
                  const v = g.cells.get(`${r}\u0000${c}`);
                  const t = v == null ? 0 : Math.min(1, (v - g.min) / span);
                  return (
                    <td key={String(c)} title={`${formatLabel(r)} · ${formatLabel(c)}: ${v == null ? '—' : fmt(v, visual)}`} style={{
                      height: 26, minWidth: 30, borderRadius: 4, textAlign: 'center',
                      background: v == null ? '#f4f5f7' : hexA(P.accent, 0.08 + t * 0.87),
                      color: t > 0.55 ? '#fff' : P.ink, fontVariantNumeric: 'tabular-nums',
                    }}>
                      {v == null ? '' : fmtC(v, visual)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
    ),
  };
}

// ── Leaderboard ───────────────────────────────────────────────────────────

function Leaderboard({ visual, dataset }) {
  const sorted = pairs({ ...visual, sort: visual.sort === 'asc' ? 'asc' : 'desc', limit: visual.limit || 10 }, dataset);
  const top = sorted.length ? Math.max(...sorted.map((s) => Math.abs(s.value))) : 0;
  return {
    legend: null,
    node: (
      <Scroll>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          {sorted.map((s, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ width: 20, fontSize: 11.5, color: i < 3 ? P.accent : P.muted, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                {i + 1}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                  <span style={{ fontSize: 12.5, color: P.ink, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{formatLabel(s.label)}</span>
                  <Num strong>{fmt(s.value, visual)}</Num>
                </div>
                <div style={{ height: 5, borderRadius: 3, background: '#eef0f3' }}>
                  <div style={{ width: `${top ? (Math.abs(s.value) / top) * 100 : 0}%`, height: '100%', borderRadius: 3, background: i < 3 ? P.accent : hexA(P.accent, 0.45) }} />
                </div>
              </div>
            </div>
          ))}
        </div>
      </Scroll>
    ),
  };
}

// ── Segmented bar ─────────────────────────────────────────────────────────

function partsWithOther(visual, dataset) {
  const parts = pairs({ ...visual, sort: 'desc', limit: null }, dataset).filter((p) => p.value > 0);
  const kept = parts.slice(0, SERIES_MAX);
  const rest = parts.slice(SERIES_MAX);
  if (rest.length) kept.push({ label: 'Other', value: rest.reduce((s, p) => s + p.value, 0), other: true });
  return kept;
}

function SegmentedBar({ visual, dataset }) {
  const parts = partsWithOther(visual, dataset);
  const total = parts.reduce((s, p) => s + p.value, 0);
  const color = (p, i) => (p.other ? P.other : SERIES[i % SERIES.length]);
  return {
    legend: null,
    node: (
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', height: '100%', gap: 16 }}>
        <div>
          <div style={{ fontSize: 24, fontWeight: 650, color: P.ink, letterSpacing: '-0.02em' }}>{fmtC(total, visual)}</div>
          <div style={{ fontSize: 11.5, color: P.muted }}>Total</div>
        </div>
        <div style={{ display: 'flex', height: 22, borderRadius: 6, overflow: 'hidden', gap: 2 }}>
          {parts.map((p, i) => (
            <div key={i} title={`${formatLabel(p.label)}: ${fmt(p.value, visual)} (${pct(p.value, total)})`}
              style={{ width: `${total ? (p.value / total) * 100 : 0}%`, background: color(p, i), minWidth: 2 }} />
          ))}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '8px 16px' }}>
          {parts.map((p, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <span style={{ width: 9, height: 9, borderRadius: 3, background: color(p, i), flexShrink: 0 }} />
              <span style={{ fontSize: 12, color: P.ink2, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{formatLabel(p.label)}</span>
              <Num strong>{pct(p.value, total)}</Num>
            </div>
          ))}
        </div>
      </div>
    ),
  };
}

// ── Treemap ───────────────────────────────────────────────────────────────

function useSize() {
  const ref = useRef(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

function TreemapBody({ visual, dataset }) {
  const [ref, { w: width, h }] = useSize();
  const items = pairs({ ...visual, sort: 'desc', limit: visual.limit || 30 }, dataset);
  const total = items.reduce((s, p) => s + Math.max(0, p.value), 0);
  const boxes = squarify(items, width, h);
  return (
    <div ref={ref} style={{ position: 'relative', width: '100%', height: '100%' }}>
      {boxes.map((b, i) => {
        const big = b.w > 70 && b.h > 34;
        return (
          <div key={i} title={`${formatLabel(b.label)}: ${fmt(b.value, visual)} (${pct(b.value, total)})`} style={{
            position: 'absolute', left: b.x, top: b.y, width: Math.max(0, b.w - 2), height: Math.max(0, b.h - 2),
            background: SERIES[i % SERIES.length], opacity: i < SERIES.length ? 0.92 : 0.6, borderRadius: 4,
            padding: big ? '6px 8px' : 0, overflow: 'hidden', color: '#fff', boxSizing: 'border-box',
          }}>
            {big && (
              <>
                <div style={{ fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{formatLabel(b.label)}</div>
                <div style={{ fontSize: 11, opacity: 0.9, fontVariantNumeric: 'tabular-nums' }}>{fmtC(b.value, visual)} · {pct(b.value, total)}</div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

const Treemap = ({ visual, dataset }) => ({
  legend: null,
  node: <TreemapBody visual={visual} dataset={dataset} />,
});

// ── Dumbbell ──────────────────────────────────────────────────────────────

function Dumbbell({ visual, dataset }) {
  const [a, b] = visual.y;
  const rows = (dataset?.rows || []).filter((r) => typeof r[a] === 'number' && typeof r[b] === 'number').slice(0, visual.limit || 20);
  const vals = rows.flatMap((r) => [r[a], r[b]]);
  const min = vals.length ? Math.min(0, ...vals) : 0;
  const max = vals.length ? Math.max(...vals) : 1;
  const pos = (v) => `${((v - min) / (max - min || 1)) * 100}%`;
  return {
    legend: [{ label: humanize(a), color: P.muted }, { label: humanize(b), color: P.accent }],
    node: (
      <Scroll>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {rows.map((r, i) => {
            const lo = Math.min(r[a], r[b]);
            const hi = Math.max(r[a], r[b]);
            const up = r[b] >= r[a];
            return (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <RowLabel width="26%">{formatLabel(r[visual.x])}</RowLabel>
                <div style={{ flex: 1, position: 'relative', height: 14 }}>
                  <div style={{ position: 'absolute', left: 0, right: 0, top: 6, height: 2, background: '#eef0f3', borderRadius: 1 }} />
                  <div style={{ position: 'absolute', left: pos(lo), width: `calc(${pos(hi)} - ${pos(lo)})`, top: 5, height: 4, background: hexA(up ? P.up : P.down, 0.45), borderRadius: 2 }} />
                  <span title={`${humanize(a)}: ${fmt(r[a], visual)}`} style={{ position: 'absolute', left: pos(r[a]), top: 2, width: 10, height: 10, marginLeft: -5, borderRadius: 5, background: P.surface, border: `2px solid ${P.muted}` }} />
                  <span title={`${humanize(b)}: ${fmt(r[b], visual)}`} style={{ position: 'absolute', left: pos(r[b]), top: 2, width: 10, height: 10, marginLeft: -5, borderRadius: 5, background: P.accent }} />
                </div>
                <Num width={112}>{fmtC(r[a], visual)} → <strong style={{ color: P.ink }}>{fmtC(r[b], visual)}</strong></Num>
              </div>
            );
          })}
        </div>
      </Scroll>
    ),
  };
}

// ── Goal ──────────────────────────────────────────────────────────────────

function Goal({ visual, dataset }) {
  const [actual, target] = visual.y;
  const rows = (dataset?.rows || []).filter((r) => typeof r[actual] === 'number' && typeof r[target] === 'number').slice(0, visual.limit || 20);
  return {
    legend: null,
    node: (
      <Scroll>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {rows.map((r, i) => {
            const ratio = r[target] ? r[actual] / r[target] : 0;
            const done = ratio >= 1;
            return (
              <div key={i}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 5 }}>
                  <span style={{ fontSize: 12.5, color: P.ink, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {visual.x ? formatLabel(r[visual.x]) : humanize(actual)}
                  </span>
                  <Num>
                    <strong style={{ color: P.ink }}>{fmtC(r[actual], visual)}</strong> of {fmtC(r[target], visual)}
                    <span style={{ marginLeft: 8, color: done ? P.up : P.ink2, fontWeight: 600 }}>{Math.round(ratio * 100)}%</span>
                  </Num>
                </div>
                <div style={{ height: 8, borderRadius: 4, background: '#eef0f3', overflow: 'hidden' }}>
                  <div style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%`, height: '100%', borderRadius: 4, background: done ? P.up : P.accent }} />
                </div>
              </div>
            );
          })}
        </div>
      </Scroll>
    ),
  };
}

// ── Small multiples ───────────────────────────────────────────────────────

const MULTIPLES_MAX = 9;

function SmallMultiples({ visual, dataset, animate }) {
  const { labels, series } = chartSeries(visual, dataset, MULTIPLES_MAX);
  const shown = series.filter((s) => !s.other);
  const max = Math.max(0, ...shown.flatMap((s) => s.values.filter((v) => typeof v === 'number')));
  const cols = shown.length <= 4 ? 2 : 3;
  return {
    legend: null,
    node: (
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoRows: '1fr', gap: 10, height: '100%' }}>
        {shown.map((s, i) => {
          const last = [...s.values].reverse().find((v) => typeof v === 'number');
          return (
            <div key={s.name} style={{ minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', border: `1px solid ${P.grid}`, borderRadius: 8, padding: '6px 8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 11.5 }}>
                <span style={{ color: P.ink2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{formatLabel(s.name)}</span>
                <Num strong>{last == null ? '—' : fmtC(last, visual)}</Num>
              </div>
              <div style={{ flex: 1, minHeight: 30, position: 'relative' }}>
                <Line
                  data={{ labels, datasets: [{ data: s.values, borderColor: SERIES[i % SERIES.length], backgroundColor: hexA(SERIES[i % SERIES.length], 0.1), fill: 'origin', borderWidth: 1.6, pointRadius: 0, tension: 0.3, spanGaps: true }] }}
                  options={{
                    responsive: true, maintainAspectRatio: false, animation: animate ? { duration: 350 } : false,
                    plugins: { legend: { display: false }, tooltip: { ...tooltip, callbacks: { title: (it) => formatLabel(it[0]?.label), label: (it) => ` ${fmt(it.parsed.y, visual)}` } } },
                    interaction: { mode: 'index', intersect: false },
                    scales: { x: { display: false }, y: { display: false, min: 0, max: max || undefined } },
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    ),
  };
}

// ── Histogram ─────────────────────────────────────────────────────────────

function Histogram({ visual, dataset, animate }) {
  const key = visual.y[0];
  const bins = histogramBins((dataset?.rows || []).map((r) => r[key]));
  const data = {
    labels: bins.map((b) => b.label),
    datasets: [{ label: 'Rows', data: bins.map((b) => b.count), backgroundColor: hexA(P.accent, 0.8), borderRadius: 2, categoryPercentage: 1, barPercentage: 0.94 }],
  };
  const options = {
    responsive: true, maintainAspectRatio: false, animation: animate ? { duration: 450 } : false,
    plugins: {
      legend: { display: false },
      tooltip: { ...tooltip, callbacks: { title: (it) => `${humanize(key)} ${it[0]?.label}`, label: (it) => ` ${formatValue(it.parsed.y, 'integer')} rows` } },
    },
    scales: {
      x: { grid: { display: false }, border: { color: P.axis }, ticks: { ...tick, maxRotation: 0, autoSkip: true, autoSkipPadding: 10 } },
      y: { grid: { color: P.grid, drawTicks: false }, border: { display: false }, beginAtZero: true, ticks: { ...tick, padding: 8, maxTicksLimit: 5, precision: 0 } },
    },
  };
  return { legend: null, node: <Bar data={data} options={options} /> };
}

// ── Key values ────────────────────────────────────────────────────────────

function KeyValues({ visual, dataset }) {
  const row = (dataset?.rows || [])[0] || {};
  const keys = visual.y.length ? visual.y : Object.keys(row);
  const format = (k) => (visual.formats && visual.formats[k]) || visual.format;
  return {
    legend: null,
    node: (
      <Scroll>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 10 }}>
          {keys.map((k) => (
            <div key={k} style={{ background: '#f7f8fa', borderRadius: 8, padding: '10px 12px', minWidth: 0 }}>
              <div style={{ fontSize: 11, color: P.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{humanize(k)}</div>
              <div style={{ fontSize: 18, fontWeight: 650, color: P.ink, marginTop: 3, fontVariantNumeric: 'tabular-nums' }}>
                {typeof row[k] === 'number' ? formatCompact(row[k], format(k), visual.currency) : formatLabel(row[k])}
              </div>
            </div>
          ))}
        </div>
      </Scroll>
    ),
  };
}

export const NEW_VISUALS = {
  funnel: Funnel,
  waterfall: Waterfall,
  heatmap: Heatmap,
  leaderboard: Leaderboard,
  segmented_bar: SegmentedBar,
  treemap: Treemap,
  dumbbell: Dumbbell,
  goal: Goal,
  small_multiples: SmallMultiples,
  histogram: Histogram,
  key_values: KeyValues,
};

/** A KPI's sparkline: one thin line, no axes. */
export function Sparkline({ values, color = P.accent, height = 34 }) {
  if (!values || values.filter((v) => typeof v === 'number').length < 2) return null;
  return (
    <div style={{ height, marginTop: 8, position: 'relative' }}>
      <Line
        data={{ labels: values.map((_, i) => i), datasets: [{ data: values, borderColor: color, backgroundColor: hexA(color, 0.1), fill: 'origin', borderWidth: 1.6, pointRadius: 0, tension: 0.3, spanGaps: true }] }}
        options={{ responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false }, tooltip: { enabled: false } }, scales: { x: { display: false }, y: { display: false } } }}
      />
    </div>
  );
}
