import React, { useCallback, useEffect, useState } from 'react';
import DashboardCard, { summarize } from '../../Dashboards/DashboardCard';
import DashboardPopup from '../../Dashboards/DashboardPopup';
import { C, SANS } from '../../Workflows/_designShared';

/**
 * A dashboard the assistant built (build_dashboard), as it sits under the
 * answer: the same card the Dashboards tab shows, with one button, Save to
 * Dashboard. Clicking the card opens the dashboard popup.
 */
export default function PresentationCard({ presentation: fromChat, onChange, onRemove, chatId = null }) {
  const [open, setOpen] = useState(false);
  const [savedId, setSavedId] = useState(null);
  // Once saved, the Dashboards tab may refresh it: show whichever copy is newer.
  const [savedCopy, setSavedCopy] = useState(null);
  const [saveState, setSaveState] = useState({ busy: false, error: null });
  const api = typeof window !== 'undefined' ? window.electronAPI?.dashboards : null;
  const presentation = savedCopy && (savedCopy.refreshedAt || '') > (fromChat?.refreshedAt || '') ? savedCopy : fromChat;

  useEffect(() => {
    let alive = true;
    if (!api || !fromChat) return undefined;
    const load = async () => {
      const r = await api.findBySource(fromChat).catch(() => null);
      if (!alive || !r?.success) return;
      setSavedId(r.id || null);
      if (!r.id) { setSavedCopy(null); return; }
      const got = await api.get(r.id).catch(() => null);
      if (alive && got?.success) setSavedCopy(got.dashboard.presentation);
    };
    load();
    const onChanged = () => load();
    window.addEventListener('ternlux:dashboards-changed', onChanged);
    return () => { alive = false; window.removeEventListener('ternlux:dashboards-changed', onChanged); };
  }, [api, fromChat]);

  const save = useCallback(async (e) => {
    e.stopPropagation();
    if (!api || saveState.busy) return;
    setSaveState({ busy: true, error: null });
    const res = await api.save({ presentation, sourceChatId: chatId }).catch((err) => ({ success: false, message: err.message }));
    if (res?.success) {
      setSavedId(res.dashboard.id);
      setSaveState({ busy: false, error: null });
      window.dispatchEvent(new CustomEvent('ternlux:dashboards-changed', { detail: { id: res.dashboard.id } }));
    } else {
      setSaveState({ busy: false, error: res?.message || 'Could not save' });
    }
  }, [api, presentation, chatId, saveState.busy]);

  // A refresh in the chat updates this message, and the saved copy if there is one.
  const handleChange = useCallback((next) => {
    if (onChange) onChange(next);
    if (savedId && api) {
      api.save({ presentation: next, sourceChatId: chatId })
        .then(() => window.dispatchEvent(new CustomEvent('ternlux:dashboards-changed', { detail: { id: savedId } })))
        .catch(() => {});
    }
  }, [onChange, savedId, api, chatId]);

  if (!presentation || !Array.isArray(presentation.sections)) return null;

  const action = !api ? null : savedId ? (
    <span style={{ fontSize: 11.5, color: C.muted, fontFamily: SANS, whiteSpace: 'nowrap' }}>✓ Saved to Dashboards</span>
  ) : (
    <button
      type="button" onClick={save} onKeyDown={(e) => e.stopPropagation()} disabled={saveState.busy}
      title={saveState.error || 'Keep it in the Dashboards tab, stored on this computer'}
      style={{
        height: 28, padding: '0 12px', borderRadius: 4, border: 'none', flexShrink: 0,
        background: C.accent, color: '#fff', fontFamily: SANS, fontSize: 12, fontWeight: 600,
        cursor: saveState.busy ? 'default' : 'pointer', opacity: saveState.busy ? 0.6 : 1,
      }}
    >
      {saveState.busy ? 'Saving…' : 'Save to Dashboard'}
    </button>
  );

  return (
    <div style={{ marginTop: 10 }}>
      <DashboardCard d={summarize(presentation)} onOpen={() => setOpen(true)} action={action} compact />
      {saveState.error && <div style={{ fontSize: 11, color: C.red, marginTop: 4, fontFamily: SANS }}>{saveState.error}</div>}
      {open && (
        <DashboardPopup
          open
          presentation={presentation}
          onChange={handleChange}
          onClose={() => setOpen(false)}
          onDelete={onRemove}
          deleteTitle="Remove this dashboard from the chat?"
          deleteText={savedId
            ? 'It is removed from this conversation. The copy saved in the Dashboards tab stays.'
            : 'It is removed from this conversation. It is not saved in the Dashboards tab, so it cannot be brought back.'}
        />
      )}
    </div>
  );
}
