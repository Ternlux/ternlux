import React, { useCallback, useEffect, useState } from 'react';
import { C, SANS, PageHeader } from '../Workflows/_designShared';
import DashboardCard from './DashboardCard';
import DashboardPopup from './DashboardPopup';

/**
 * The Dashboards tab: dashboards saved from the chat ("Save to Dashboard"),
 * stored locally (public/dashboards/store.js). A card opens the dashboard in a
 * popup, the way a workflow opens in its editor.
 */
const api = () => (typeof window !== 'undefined' ? window.electronAPI?.dashboards : null);
const changed = () => window.dispatchEvent(new CustomEvent('ternlux:dashboards-changed'));

export default function DashboardsTab({ openId = null, onOpenHandled }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  const [opened, setOpened] = useState(null); // { id, presentation }

  const load = useCallback(async () => {
    const a = api();
    if (!a) { setError('Dashboards are only available in the desktop app.'); setList([]); return; }
    const res = await a.list();
    if (res?.success) { setList(res.dashboards); setError(null); } else { setError(res?.message || 'Could not load dashboards.'); setList([]); }
  }, []);

  const open = useCallback(async (id) => {
    const res = await api()?.get(id);
    if (res?.success) setOpened({ id, presentation: res.dashboard.presentation });
    else setError(res?.message || 'Could not open this dashboard.');
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const on = () => load();
    window.addEventListener('ternlux:dashboards-changed', on);
    return () => window.removeEventListener('ternlux:dashboards-changed', on);
  }, [load]);
  useEffect(() => {
    if (!openId) return;
    open(openId);
    if (onOpenHandled) onOpenHandled();
  }, [openId, onOpenHandled, open]);

  const onChange = useCallback((next) => {
    setOpened((o) => (o ? { ...o, presentation: next } : o));
    changed();
  }, []);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: C.surface, fontFamily: SANS }}>
      <PageHeader
        title="Dashboards"
        sub="Saved from the chat and stored on this computer. Refresh re-runs the analysis you approved on current data."
      />
      <div style={{ flex: 1, overflow: 'auto', padding: 24 }}>
        {error && <div style={{ fontSize: 12, color: C.red, marginBottom: 12 }}>{error}</div>}
        {list === null ? (
          <div style={{ fontSize: 12, color: C.dim }}>Loading…</div>
        ) : list.length === 0 ? (
          <div style={{
            maxWidth: 460, margin: '48px auto', textAlign: 'center', color: C.muted, fontSize: 13, lineHeight: 1.6,
            background: '#fff', border: `1px solid ${C.border}`, borderRadius: 8, padding: '28px 24px',
          }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 6 }}>No dashboards yet</div>
            Ask the assistant for a dashboard, for example &ldquo;Build a dashboard of sales by month and region&rdquo;.
            When it is ready, click <strong>Save to Dashboard</strong> on its card and it appears here.
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 14 }}>
            {list.map((d) => <DashboardCard key={d.id} d={d} onOpen={() => open(d.id)} />)}
          </div>
        )}
      </div>

      {opened && (
        <DashboardPopup
          open
          presentation={opened.presentation}
          savedId={opened.id}
          onChange={onChange}
          onClose={() => { setOpened(null); load(); }}
          onDelete={async () => {
            const res = await api()?.remove(opened.id);
            if (!res?.success) throw new Error(res?.message || 'Could not delete');
            changed();
          }}
        />
      )}
    </div>
  );
}
