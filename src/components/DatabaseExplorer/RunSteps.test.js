import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import RunSteps, { formatMs } from './RunSteps';

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });

let root;
let container;
beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

test('lists each step with its detail and time, flagging failures', async () => {
  await act(async () => {
    root.render(<RunSteps steps={[
      { id: 1, label: 'Views for Sample_data', detail: '112 tables, built now', status: 'done', ms: 2342 },
      { id: 2, label: 'Running the statement in DuckDB', status: 'failed', ms: 12 },
    ]} />);
  });
  const text = container.textContent;
  expect(text).toContain('Views for Sample_data');
  expect(text).toContain('112 tables, built now');
  expect(text).toContain('2.3 s');
  expect(container.querySelector('[aria-label="failed"]')).toBeTruthy();
});

test('an empty live list shows nothing (the header says it is starting)', async () => {
  await act(async () => { root.render(<RunSteps steps={[]} live startedAt={Date.now()} />); });
  expect(container.textContent).not.toContain('No steps');
});

test('formats times', () => {
  expect(formatMs(18)).toBe('18 ms');
  expect(formatMs(18600)).toBe('18.6 s');
  expect(formatMs(125000)).toBe('2 min 5 s');
  expect(formatMs(null)).toBe('');
});
