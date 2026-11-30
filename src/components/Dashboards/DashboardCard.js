import React, { useState } from 'react';
import { C, SANS } from '../Workflows/_designShared';
import { aggregate, formatCompact } from '../Chat/Presentation/presentationData';
import { formatDateTime, formatShortDateTime } from '../Chat/Presentation/PresentationViewer';

/**
 * One dashboard as a card: title, scope, up to three headline numbers and when
 * its data was last pulled. The Dashboards tab lists these, and the chat shows
 * the same card under an answer that built one. Clicking it opens the popup.
 */

const KPI_PREVIEW = 3;

/** The card's fields from a full dashboard (the chat has the whole thing). */
export function summarize(p) {
  const datasets = (p && p.datasets) || {};
  const sections = (p && p.sections) || [];
  return {
    title: (p && p.title) || 'Dashboard',
    subtitle: (p && p.subtitle) || '',
    refreshedAt: (p && (p.refreshedAt || p.createdAt)) || null,
    refreshable: !!(p && p.analysis && p.analysis.code),
    sections: sections.length,
    visuals: sections.reduce((n, s) => n + ((s && s.visuals) || []).length, 0),
    kpis: ((p && p.kpis) || []).slice(0, KPI_PREVIEW).map((k) => ({
      label: k.label,
      format: k.format,
      currency: k.currency,
      value: datasets[k.dataset] ? aggregate(datasets[k.dataset].rows || [], k.column, k.agg) : null,
    })),
  };
}

export const ago = (iso) => {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (Number.isNaN(t)) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return formatDateTime(iso);
};

export default function DashboardCard({ d, onOpen, action = null, compact = false }) {
  const [hov, setHov] = useState(false);
  const open = (e) => {
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onOpen();
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Open dashboard ${d.title}`}
      onClick={open}
      onKeyDown={open}
      onMouseOver={() => setHov(true)}
      onMouseOut={() => setHov(false)}
      style={{
        textAlign: 'left', background: '#fff', border: `1px solid ${hov ? C.border2 : C.border}`, borderRadius: 8,
        padding: compact ? '12px 14px' : '14px 16px', cursor: 'pointer', fontFamily: SANS,
        display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0, outline: 'none',
        boxShadow: hov ? '0 4px 14px rgba(16,24,40,0.06)' : 'none', transition: 'box-shadow 0.15s, border-color 0.15s',
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, color: C.text, lineHeight: 1.35 }}>{d.title}</div>
        {d.subtitle && (
          <div style={{ fontSize: 12, color: C.muted, marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {d.subtitle}
          </div>
        )}
      </div>
      {d.kpis.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${d.kpis.length}, minmax(0, 1fr))`, gap: 8 }}>
          {d.kpis.map((k, i) => (
            <div key={i} style={{ background: C.surface, borderRadius: 6, padding: '7px 9px', minWidth: 0 }}>
              <div style={{ fontSize: 10.5, color: C.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{k.label}</div>
              <div style={{ fontSize: 15, fontWeight: 650, color: C.text, marginTop: 1 }}>
                {k.value == null ? '—' : formatCompact(k.value, k.format, k.currency)}
              </div>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <span style={{ fontSize: 11, color: C.dim, flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          <span title={formatDateTime(d.refreshedAt)}>Last refreshed {formatShortDateTime(d.refreshedAt) || '—'}</span>
          {' · '}{d.sections} section{d.sections === 1 ? '' : 's'}
        </span>
        {action}
      </div>
    </div>
  );
}
