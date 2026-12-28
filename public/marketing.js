/**
 * Marketing popups (main process).
 *
 * On start the app asks the Ternlux API (backend/routes/marketing.js) whether
 * there is a popup this device has not had yet. The server decides and keeps
 * track: a popup is given to a device once, and only the newest of several.
 * The renderer shows it (src/components/Marketing/MarketingPopup.js) and
 * reports whether the user clicked a button or closed it.
 *
 * The device id is a random UUID kept in userData/device-id.json. It identifies
 * this install to the marketing endpoint only; analytics never sends it.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, shell } = require('electron');

const BACKEND_URL = (process.env.BACKEND_URL || 'https://api.ternlux.com').replace(/\/+$/, '');
const DEVICE_FILE = 'device-id.json';
// Popups this install has already shown. The server keeps the real record;
// this is a local safety net so a popup never shows twice even if the server
// loses or misses its record.
const SEEN_FILE = 'marketing-seen.json';
const MAX_SEEN = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIMEOUT_MS = 8000;

let deviceId = null;
let checkPromise = null; // one check per launch, however often the renderer asks
let currentPopup = null; // the popup handed to the renderer, for its button links
let handedOut = false;    // a window reload in the same launch must not show it again

function getDeviceId() {
  if (deviceId) return deviceId;
  const file = path.join(app.getPath('userData'), DEVICE_FILE);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).deviceId;
    if (UUID_RE.test(saved)) deviceId = saved;
  } catch { /* first launch, or an unreadable file: make a new id */ }
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    try {
      fs.writeFileSync(file, JSON.stringify({ deviceId }, null, 2), 'utf8');
    } catch (err) {
      console.warn('[marketing] could not save the device id:', err.message);
    }
  }
  return deviceId;
}

function seenPath() {
  return path.join(app.getPath('userData'), SEEN_FILE);
}

function readSeen() {
  try {
    const ids = JSON.parse(fs.readFileSync(seenPath(), 'utf8')).shown;
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function markSeen(popupId) {
  const ids = readSeen().filter((id) => id !== popupId);
  ids.push(popupId);
  try {
    // Written to a temp file and renamed, so a crash never leaves it half-written.
    const file = seenPath();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ shown: ids.slice(-MAX_SEEN) }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    console.warn('[marketing] could not save the shown popups:', err.message);
  }
}

async function post(route, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BACKEND_URL}/api/marketing/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The popup to show this launch, or null. Only the first call gets it: a
 * reloaded window asks again and gets null. Never throws: no popup on failure.
 */
async function check() {
  if (!checkPromise) {
    checkPromise = post('check', {
      deviceId: getDeviceId(),
      appVersion: (() => { try { return app.getVersion(); } catch { return ''; } })(),
      platform: process.platform,
    })
      .then((data) => {
        currentPopup = data.popup || null;
        return currentPopup;
      })
      .catch((err) => {
        console.warn('[marketing] check failed:', err.message);
        return null;
      });
  }
  const popup = await checkPromise;
  if (!popup || handedOut) return null;
  handedOut = true;
  if (readSeen().includes(popup.id)) {
    console.warn(`[marketing] popup ${popup.id} was already shown on this device; not showing it again`);
    return null;
  }
  // Recorded before the renderer shows it, so a crash mid-popup still counts.
  markSeen(popup.id);
  return popup;
}

const isWebLink = (url) => {
  try { return ['https:', 'http:'].includes(new URL(url).protocol); } catch { return false; }
};

/**
 * The user's answer: action 'clicked' (with buttonId) or 'closed'. A click
 * opens that button's link in the browser; the link comes from the popup the
 * server sent, not from the renderer. Every click is recorded.
 */
async function report({ popupId, action, buttonId } = {}) {
  if (!currentPopup || currentPopup.id !== popupId) return { success: false, message: 'unknown popup' };
  // A link button leaves the popup open (the user may follow several); a
  // button with no link closes it.
  let closes = false;
  if (action === 'clicked') {
    const button = (currentPopup.buttons || []).find((b) => b.id === buttonId);
    if (!button) return { success: false, message: 'unknown button' };
    if (button.url && isWebLink(button.url)) shell.openExternal(button.url);
    else closes = true;
  } else if (action !== 'closed') {
    return { success: false, message: 'unknown action' };
  }
  try {
    const data = await post('event', { deviceId: getDeviceId(), popupId, action, buttonId, closes });
    return { success: true, recorded: data.recorded };
  } catch (err) {
    console.warn('[marketing] could not record the answer:', err.message);
    return { success: false, message: err.message };
  }
}

function registerMarketingIpc(ipcMain) {
  ipcMain.handle('marketing:check', () => check());
  ipcMain.handle('marketing:report', (_event, args) => report(args));
}

module.exports = { registerMarketingIpc, getDeviceId, _isWebLink: isWebLink, _check: check, _readSeen: readSeen };
