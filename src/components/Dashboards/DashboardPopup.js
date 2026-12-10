import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Modal } from 'antd';
import { C, SANS, Btn, fullscreenModalProps } from '../Workflows/_designShared';
import {
  InlineDashboard, PresentOverlay, PrintDashboard, exportDashboardPdf,
  useRefresh, formatDateTime, REFRESH_UNAVAILABLE,
} from '../Chat/Presentation/PresentationViewer';
import { aggregate, formatCompact, kpiDelta } from '../Chat/Presentation/presentationData';

/**
 * What the chat is told about the open dashboard (App → ChatAssistant's
 * activeContext): enough to answer "why is revenue down?" in context, plus the
 * id the assistant passes to get_dashboard for the rows.
 */
export function dashboardContext(p, savedId) {
  const id = savedId || p.id || (p.createdAt ? `${p.createdAt}|${p.title || ''}` : null);
  const datasets = p.datasets || {};
  const kpis = (p.kpis || []).map((k) => {
    const rows = datasets[k.dataset]?.rows || [];
    const v = aggregate(rows, k.column, k.agg);
    const d = kpiDelta(k, rows);
    return `${k.label}: ${v == null ? '—' : formatCompact(v, k.format, k.currency)}${d ? ` (${d.pct >= 0 ? '+' : ''}${d.pct.toFixed(1)}%)` : ''}`;
  });
  const summary = [
    `A dashboard the user has open${savedId ? ' (saved in the Dashboards tab)' : ' (in a chat, not saved)'}.`,
    p.subtitle ? `Scope: ${p.subtitle}` : null,
    `Last refreshed: ${formatDateTime(p.refreshedAt || p.createdAt)}${p.textStale ? ' — the written findings are older than these numbers' : ''}`,
    kpis.length ? `KPIs: ${kpis.join('; ')}` : null,
    `Sections: ${(p.sections || []).map((s, i) => `${i + 1}. ${s.heading}`).join(' ')}`,
    `Datasets: ${Object.values(datasets).map((d) => `${d.name} (${(d.rows || []).length} rows)`).join(', ')}`,
    'Call get_dashboard with this Id for the rows, charts and analysis code.',
  ].filter(Boolean).join('\n');
  return { kind: 'dashboard', id, name: p.title, summary };
}

const setChatContext = (ctx) => window.dispatchEvent(new CustomEvent('ternlux:chat-context', { detail: ctx }));

/**
 * A dashboard opened as a popup, the same way a workflow opens in its editor.
 * The only controls are Refresh and a ⋮ menu (Present, Export PDF, Delete), plus the ✕
 * that closes it. Used by the Dashboards tab and by the chat's dashboard card.
 *
 *   savedId   set for a saved dashboard: Refresh updates it in the local store.
 *             Unset (in the chat), Refresh re-runs the analysis and onChange
 *             hands the new version back for the chat to keep.
 *   onDelete  async () => void, called after the user confirms.
 */
const KebabIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="5" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="12" cy="19" r="1.7" />
  </svg>
);

function Kebab({ items }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        type="button" aria-label="More actions" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        style={{
          width: 30, height: 30, borderRadius: 4, border: `1px solid ${open ? C.border2 : 'transparent'}`,
          background: open ? C.s2 : 'none', color: C.muted, cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}
        onMouseOver={(e) => { e.currentTarget.style.background = C.s2; }}
        onMouseOut={(e) => { if (!open) e.currentTarget.style.background = 'none'; }}
      >
        <KebabIcon />
      </button>
      {open && (
        <div role="menu" style={{
          position: 'absolute', top: '100%', right: 0, marginTop: 4, zIndex: 10, minWidth: 150,
          background: '#fff', border: `1px solid ${C.border}`, borderRadius: 6, overflow: 'hidden',
          boxShadow: '0 8px 24px rgba(0,0,0,0.1)',
        }}>
          {items.map((it) => (
            <button
              key={it.label} type="button" role="menuitem"
              onClick={() => { setOpen(false); it.onClick(); }}
              style={{
                display: 'block', width: '100%', padding: '8px 12px', textAlign: 'left', border: 'none',
                background: 'none', cursor: 'pointer', fontSize: 12, fontFamily: SANS, color: it.danger ? C.red : C.text,
              }}
              onMouseOver={(e) => { e.currentTarget.style.background = it.danger ? C.rD : C.surface; }}
              onMouseOut={(e) => { e.currentTarget.style.background = 'none'; }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DashboardPopup({
  open, presentation, savedId = null, onClose, onChange, onDelete,
  deleteTitle = 'Delete this dashboard?', deleteText = 'It is removed from the Dashboards tab. This cannot be undone.',
}) {
  const [current, setCurrent] = useState(presentation);
  const [presenting, setPresenting] = useState(false);
  // Stable: present mode re-enters full screen whenever this changes.
  const exitPresent = useCallback(() => setPresenting(false), []);
  useEffect(() => { setCurrent(presentation); }, [presentation]);
  const [printView, setPrintView] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState(null);

  const exportPdf = async () => {
    if (exporting) return;
    setExporting(true);
    setExportNote(null);
    const res = await exportDashboardPdf(current, setPrintView);
    setExporting(false);
    if (res.ok) setExportNote({ text: `Saved to ${res.filePath}` });
    else if (res.error) setExportNote({ text: res.error, error: true });
  };

  const onRefreshed = useCallback((next, saved) => {
    setCurrent(next);
    setExportNote(null);
    if (onChange) onChange(next, saved);
  }, [onChange]);
  const { refresh, busy, error, errorDetail, canRefresh } = useRefresh({ presentation: current, savedId, onChange: onRefreshed });

  // While it is open, this dashboard is what the chat is about — and its newest
  // numbers after a refresh. Closing hands the chat back.
  useEffect(() => {
    if (!open || !current) return undefined;
    setChatContext(dashboardContext(current, savedId));
    return undefined;
  }, [open, current, savedId]);
  useEffect(() => () => setChatContext(null), []);

  const confirmDelete = () => Modal.confirm({
    title: deleteTitle,
    content: deleteText,
    okText: 'Delete',
    okType: 'danger',
    cancelText: 'Cancel',
    zIndex: 2100,
    onOk: async () => { await onDelete(); onClose(); },
  });

  if (!current) return null;
  return (
    <>
      <Modal
        open={open}
        onCancel={onClose}
        footer={null}
        {...fullscreenModalProps({ bodyPadding: 0 })}
        // Like the workflow editor: the popup draws its own ✕ next to its controls.
        closable={false}
        destroyOnClose
      >
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontFamily: SANS }}>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px 12px 24px', flexShrink: 0,
            borderBottom: `1px solid ${C.border}`, background: '#fff',
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 650, color: C.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {current.title}
              </div>
              <div title={errorDetail || exportNote?.text || undefined} style={{ fontSize: 11.5, color: error || exportNote?.error ? C.red : C.dim, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {error || (exporting ? 'Exporting PDF…' : null) || exportNote?.text || (canRefresh ? `Last refreshed ${formatDateTime(current.refreshedAt || current.createdAt)}` : REFRESH_UNAVAILABLE)}
              </div>
            </div>
            <Btn variant="primary" onClick={refresh} disabled={!canRefresh || busy}>
              {busy ? 'Refreshing…' : 'Refresh'}
            </Btn>
            <Kebab items={[
              { label: 'Present', onClick: () => setPresenting(true) },
              { label: exporting ? 'Exporting…' : 'Export PDF', onClick: exportPdf },
              ...(onDelete ? [{ label: 'Delete', danger: true, onClick: confirmDelete }] : []),
            ]} />
            <button
              type="button" aria-label="Close" title="Close (Esc)" onClick={onClose}
              style={{
                width: 30, height: 30, borderRadius: 4, border: 'none', background: 'none', color: C.muted,
                cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
              onMouseOver={(e) => { e.currentTarget.style.background = C.s2; }}
              onMouseOut={(e) => { e.currentTarget.style.background = 'none'; }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
          <div style={{ flex: 1, minHeight: 0, opacity: busy ? 0.55 : 1, transition: 'opacity 0.2s' }}>
            <InlineDashboard presentation={current} />
          </div>
        </div>
      </Modal>
      {presenting && <PresentOverlay presentation={current} onExit={exitPresent} />}
      {printView && <PrintDashboard presentation={current} />}
    </>
  );
}
