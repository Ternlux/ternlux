import React, { useEffect, useState, useCallback } from 'react';
import { C, SANS, MONO } from '../Workflows/_designShared';

/**
 * "Approve before this runs" — shown when an AI app connected over MCP asks
 * Ternlux to run its own JavaScript (public/mcp/approvals.js). Styled like the
 * chat's code approval (ApprovalPanel in Chat/ChatAssistant.js): a small card,
 * the explanation first, the code behind a "Show code" toggle.
 *
 * Nothing runs until the user clicks Run; Don't run or waiting past the
 * deadline refuses it. Requests queue and are shown one at a time, oldest
 * first. Mounted once at the app root, bottom-left, over any screen.
 */
const secondsLeft = (expiresAt) => Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

const McpCodeApproval = () => {
  const api = window.electronAPI && window.electronAPI.mcp;
  const [queue, setQueue] = useState([]);
  const [busy, setBusy] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!api || !api.onApprovalRequest) return undefined;
    const add = (req) => setQueue((q) => (q.some((r) => r.id === req.id) ? q : [...q, req]));
    const drop = ({ id }) => setQueue((q) => q.filter((r) => r.id !== id));
    // A request sent before this window mounted (e.g. after a reload).
    api.pendingApprovals().then((list) => (list || []).forEach(add)).catch(() => {});
    const offRequest = api.onApprovalRequest(add);
    const offClosed = api.onApprovalClosed(drop);
    return () => { offRequest(); offClosed(); };
  }, [api]);

  const current = queue[0] || null;

  // Count down the deadline while a card is open; each new request starts collapsed.
  useEffect(() => {
    if (!current) return undefined;
    setShowCode(false);
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [current && current.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const answer = useCallback(async (approved) => {
    if (!current || busy) return;
    setBusy(true);
    try { await api.respondApproval(current.id, approved); } catch (_) { /* closed elsewhere */ }
    setQueue((q) => q.filter((r) => r.id !== current.id));
    setBusy(false);
  }, [api, current, busy]);

  if (!current) return null;
  const who = current.client || 'An AI app';
  const code = current.code || '';
  const lines = code ? code.split('\n').length : 0;
  const more = queue.length - 1;

  return (
    <div
      role="dialog"
      aria-label={`${who} wants to run code`}
      style={{
        position: 'fixed', left: 16, bottom: 16, zIndex: 2000, width: 380, maxWidth: 'calc(100vw - 32px)',
        padding: '9px 10px', borderRadius: 6, background: '#fffbeb', border: '1px solid #fcd34d',
        boxShadow: '0 6px 24px rgba(17,24,39,0.12)', fontFamily: SANS,
      }}
    >
      <div style={{
        fontSize: 9, fontFamily: MONO, fontWeight: 700, letterSpacing: '0.08em',
        color: '#b45309', textTransform: 'uppercase', marginBottom: 4,
        display: 'flex', justifyContent: 'space-between', gap: 8,
      }}
      >
        <span>{who} · approve before this runs</span>
        {more > 0 && <span>+{more} waiting</span>}
      </div>

      <div style={{ color: C.text, fontSize: 12, lineHeight: 1.5 }}>
        {current.explanation || 'No explanation given — read the code before running it.'}
      </div>

      {code && (
        <>
          <button
            type="button"
            onClick={() => setShowCode((v) => !v)}
            style={{
              marginTop: 5, padding: 0, background: 'none', border: 'none', cursor: 'pointer',
              color: C.muted, fontFamily: MONO, fontSize: 9.5, letterSpacing: '0.06em',
              textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: 4,
            }}
          >
            <span style={{ display: 'inline-block', transform: showCode ? 'rotate(90deg)' : 'none', transition: 'transform 0.12s' }}>›</span>
            {showCode ? 'Hide code' : `Show code · ${lines} line${lines === 1 ? '' : 's'}`}
          </button>
          {showCode && (
            <pre style={{
              margin: '5px 0 0', padding: '6px 7px', borderRadius: 3, background: '#fff',
              border: `1px solid ${C.border}`, fontFamily: MONO, fontSize: 9.5, lineHeight: 1.5,
              color: C.text, maxHeight: 220, overflow: 'auto', whiteSpace: 'pre', tabSize: 2,
            }}
            >
              {code}
            </pre>
          )}
        </>
      )}

      <div style={{ display: 'flex', gap: 6, marginTop: 7 }}>
        <button
          type="button"
          onClick={() => answer(true)}
          disabled={busy}
          style={{
            padding: '4px 10px', borderRadius: 4, border: 'none', background: C.accent, color: '#fff',
            cursor: busy ? 'default' : 'pointer', fontSize: 11, fontWeight: 600, fontFamily: SANS, opacity: busy ? 0.6 : 1,
          }}
        >
          Run this code
        </button>
        <button
          type="button"
          onClick={() => answer(false)}
          disabled={busy}
          style={{
            padding: '4px 10px', borderRadius: 4, border: `1px solid ${C.border2}`, background: '#fff',
            color: C.text, cursor: busy ? 'default' : 'pointer', fontSize: 11, fontWeight: 600, fontFamily: SANS,
          }}
        >
          Don&apos;t run
        </button>
      </div>
      <div style={{ marginTop: 5, fontSize: 9.5, color: C.dim, lineHeight: 1.45 }}>
        Runs on this computer. Its queries are read-only, but the code can use your saved API keys.
        {' '}Refused in {clock(secondsLeft(current.expiresAt))}.
      </div>
    </div>
  );
};

export default McpCodeApproval;
