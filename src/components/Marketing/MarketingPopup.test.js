import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import MarketingPopup, { _resetForTests, buildDocument } from './MarketingPopup';

// antd reads these in jsdom.
beforeAll(() => {
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  global.IS_REACT_ACT_ENVIRONMENT = true;
});

const settle = async (ms = 50) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
const byText = (sel, text) => [...document.querySelectorAll(sel)].find((el) => el.textContent.trim() === text);

const POPUP = {
  id: 'p1',
  title: 'Ternlux 1.4.1',
  body: 'First paragraph.\n\nSecond paragraph.',
  imageUrl: null,
  buttons: [{ id: 'later', label: 'Maybe later' }, { id: 'go', label: 'See what changed', url: 'https://ternlux.com' }],
};

let root;
let container;
beforeEach(() => {
  // The component asks once per launch (a module-level flag).
  _resetForTests();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; delete window.electronAPI; });

const mount = async (popup) => {
  window.electronAPI = { marketing: { check: jest.fn(async () => popup), report: jest.fn(async () => ({ success: true })) } };
  await act(async () => { root.render(<MarketingPopup />); });
  await settle();
  return window.electronAPI.marketing;
};

test('shows the popup the main process returns, with its paragraphs and buttons', async () => {
  await mount(POPUP);
  expect(document.querySelector('.ant-modal-title').textContent).toBe('Ternlux 1.4.1');
  expect([...document.querySelectorAll('.ant-modal-body .ant-typography')].map((p) => p.textContent))
    .toEqual(['First paragraph.', 'Second paragraph.']);
  expect(byText('button', 'See what changed')).toBeTruthy();
});

test('a link button reports a click and leaves the popup open', async () => {
  const api = await mount(POPUP);
  await act(async () => { byText('button', 'See what changed').click(); });
  await settle(400);
  expect(api.report).toHaveBeenCalledWith({ popupId: 'p1', action: 'clicked', buttonId: 'go' });
  expect(byText('button', 'See what changed ✓')).toBeTruthy();
  expect(document.querySelector('.ant-modal-wrap').style.display).not.toBe('none');
});

test('a button with no link reports a click and closes the popup', async () => {
  const api = await mount(POPUP);
  await act(async () => { byText('button', 'Maybe later').click(); });
  await settle(600);
  expect(api.report).toHaveBeenCalledWith({ popupId: 'p1', action: 'clicked', buttonId: 'later' });
  const wrap = document.querySelector('.ant-modal-wrap');
  expect(!wrap || wrap.style.display === 'none').toBe(true);
});

test('the X reports a close', async () => {
  const api = await mount(POPUP);
  await act(async () => { document.querySelector('.ant-modal-close').click(); });
  expect(api.report).toHaveBeenCalledWith({ popupId: 'p1', action: 'closed', buttonId: undefined });
});

test('shows nothing when there is no popup', async () => {
  const api = await mount(null);
  expect(api.check).toHaveBeenCalledTimes(1);
  expect(document.querySelector('.ant-modal')).toBeNull();
});

test('an html popup renders in a frame with scripts off and a strict content policy', async () => {
  await mount({ ...POPUP, html: '<h1>Hi</h1><a data-button="go">Go</a><script>window.parent.hacked = 1</script>', css: 'h1 { color: red }' });
  const frame = document.querySelector('.ant-modal iframe');
  expect(frame).toBeTruthy();
  expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
  const srcdoc = frame.getAttribute('srcdoc');
  expect(srcdoc).toContain("default-src 'none'");
  expect(srcdoc).toContain('<h1>Hi</h1>');
  expect(srcdoc).toContain('h1 { color: red }');
  expect(window.hacked).toBeUndefined();
});

test('buildDocument puts the policy before the popup styles and html', () => {
  const doc = buildDocument('<p>x</p>', 'p{}');
  expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('p{}'));
  expect(doc.indexOf('p{}')).toBeLessThan(doc.indexOf('<p>x</p>'));
});
