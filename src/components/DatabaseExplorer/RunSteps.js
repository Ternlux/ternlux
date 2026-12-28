import React, { useEffect, useState } from 'react';
import { C, MONO, SANS } from './theme';

// What the backend did for a run, step by step (public/database/runProgress.js):
// finding the connection's siblings, building views, working out a file's
// column types, running the statement, preparing rows. Shown live while a
// statement runs, and kept under the results as "What happened".

export const formatMs = (ms) => {
  if (ms == null) return '';
  if (ms >= 60000) return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
};

const SLOW_MS = 1000;

const StatusMark = ({ status }) => {
  if (status === 'running') {
    return (
      <span
        aria-label="running"
        style={{
          width: 8, height: 8, borderRadius: '50%', background: C.amber, display: 'inline-block',
          animation: 'tlx-run-pulse 1s ease-in-out infinite',
        }}
      />
    );
  }
  const failed = status === 'failed';
  return (
    <span aria-label={failed ? 'failed' : 'done'} style={{ fontSize: 11, color: failed ? C.red : C.muted, width: 10, textAlign: 'center' }}>
      {failed ? '✕' : '✓'}
    </span>
  );
};

/**
 * The step list. `live` ticks the running step's elapsed time; `startedAt` is
 * when the run began in this window, which the steps' `at` offsets count from.
 */
// The statement's query plan, last in the list: fetched when asked for, since
// it is one more round trip to the database.
const PlanRow = ({ explain }) => {
  const { state, load } = explain;
  return (
    <div style={{ padding: '4px 0' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span style={{ width: 12, textAlign: 'center', color: C.muted, fontSize: 11 }}>{state && state.plan ? '✓' : '·'}</span>
        <span style={{ color: C.text }}>Query plan</span>
        <span style={{ color: C.muted, fontSize: 11, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {state && state.label ? state.label : 'how the database would run this statement, without running it again'}
        </span>
        {!state && (
          <button
            type="button"
            onClick={load}
            style={{ fontSize: 10, fontFamily: MONO, color: C.accent, background: 'none', border: `1px solid ${C.border}`, borderRadius: 4, padding: '2px 8px', cursor: 'pointer' }}
          >
            Show plan
          </button>
        )}
        {state && state.loading && <span style={{ fontSize: 11, color: C.muted, fontFamily: MONO }}>loading…</span>}
      </div>
      {state && state.error && (
        <div style={{ marginTop: 4, marginLeft: 20, fontSize: 11, color: C.red, fontFamily: MONO, whiteSpace: 'pre-wrap' }}>{state.error}</div>
      )}
      {state && state.plan && (
        <pre style={{
          margin: '6px 0 0 20px', padding: '8px 10px', background: C.surface, border: `1px solid ${C.border}`, borderRadius: 4,
          fontFamily: MONO, fontSize: 11, color: C.text, whiteSpace: 'pre', overflow: 'auto', maxHeight: 260,
        }}>
          {state.plan}
        </pre>
      )}
    </div>
  );
};

export default function RunSteps({ steps = [], live = false, startedAt = null, explain = null }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!live) return undefined;
    const id = setInterval(() => setTick((t) => t + 1), 250);
    return () => clearInterval(id);
  }, [live]);

  const now = Date.now();
  return (
    <div style={{ fontFamily: SANS, fontSize: 12 }}>
      <style>{'@keyframes tlx-run-pulse { 0%,100% { opacity: .35 } 50% { opacity: 1 } }'}</style>
      {/* Live, the header above already says it is starting. */}
      {steps.length === 0 && !live && (
        <div style={{ color: C.muted, padding: '4px 0' }}>No steps recorded.</div>
      )}
      {steps.map((s) => {
        const ms = s.status === 'running' && live && startedAt != null
          ? Math.max(0, now - startedAt - (s.at || 0))
          : s.ms;
        return (
          <div
            key={s.id}
            style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '3px 0', borderBottom: `1px solid ${C.border}` }}
          >
            <span style={{ width: 12, display: 'inline-flex', justifyContent: 'center', alignSelf: 'center' }}>
              <StatusMark status={s.status} />
            </span>
            <span style={{ color: s.status === 'failed' ? C.red : C.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
              {s.label}
            </span>
            {s.detail && (
              <span style={{ color: C.muted, fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flex: 1 }}>
                {s.detail}
              </span>
            )}
            {!s.detail && <span style={{ flex: 1 }} />}
            <span style={{
              fontFamily: MONO, fontSize: 11, flexShrink: 0,
              color: ms != null && ms >= SLOW_MS ? C.amber : C.muted,
            }}>
              {formatMs(ms)}
            </span>
          </div>
        );
      })}
      {explain && !live && <PlanRow explain={explain} />}
    </div>
  );
}
