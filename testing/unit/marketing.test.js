// public/marketing.js: once per launch, the local "already shown" record, and
// which clicks close the popup. Electron and the network are stubbed.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

let userData;
const opened = [];
const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') {
    return {
      app: { getPath: () => userData, getVersion: () => '1.4.1' },
      shell: { openExternal: (url) => opened.push(url) },
    };
  }
  return origLoad.call(this, request, ...rest);
};

const POPUP = {
  id: 'p1',
  title: 'Hi',
  buttons: [{ id: 'reddit', label: 'Reddit', url: 'https://www.reddit.com/r/TernluxCommunity/' }, { id: 'later', label: 'Later' }],
};
let posts;
let serverPopup;

function fresh() {
  delete require.cache[require.resolve('../../public/marketing.js')];
  return require('../../public/marketing.js');
}

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tlx-marketing-'));
  opened.length = 0;
  posts = [];
  serverPopup = POPUP;
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ route: url.split('/').pop(), body });
    const data = url.endsWith('/check') ? { success: true, popup: serverPopup } : { success: true, recorded: true };
    return { ok: true, json: async () => data };
  };
});

test('the popup is handed out once per launch and recorded locally', async () => {
  const m = fresh();
  assert.equal((await m._check()).id, 'p1');
  assert.equal(await m._check(), null);
  assert.deepEqual(m._readSeen(), ['p1']);
  assert.match(posts[0].body.deviceId, /^[0-9a-f-]{36}$/);
});

test('a popup already shown on this device is not shown again, whatever the server says', async () => {
  await fresh()._check();
  const nextLaunch = fresh();
  assert.equal(await nextLaunch._check(), null);
});

test('the device id survives a restart', async () => {
  await fresh()._check();
  serverPopup = null;
  await fresh()._check();
  assert.equal(posts[0].body.deviceId, posts[1].body.deviceId);
});

test('a link button opens its page and keeps the popup open; others close it', async () => {
  const m = fresh();
  const ipc = {};
  m.registerMarketingIpc({ handle: (name, fn) => { ipc[name] = fn; } });
  await ipc['marketing:check']();
  await ipc['marketing:report'](null, { popupId: 'p1', action: 'clicked', buttonId: 'reddit' });
  await ipc['marketing:report'](null, { popupId: 'p1', action: 'clicked', buttonId: 'later' });
  assert.deepEqual(opened, ['https://www.reddit.com/r/TernluxCommunity/']);
  const events = posts.filter((p) => p.route === 'event').map((p) => [p.body.buttonId, p.body.closes]);
  assert.deepEqual(events, [['reddit', false], ['later', true]]);
});

test('only web links are opened', () => {
  const m = fresh();
  assert.equal(m._isWebLink('https://ternlux.com'), true);
  assert.equal(m._isWebLink('file:///etc/passwd'), false);
  assert.equal(m._isWebLink('javascript:alert(1)'), false);
});
