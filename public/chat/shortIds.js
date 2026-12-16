/**
 * Short ids for the chat prompt: c1, c2… for connections, w1, w2… for workflows.
 *
 * The workspace snapshot lists every connection and workflow by id, and a real
 * id is expensive: a connection's UUID (986b9a26-4066-442a-…) is 20+ tokens, a
 * workflow's wf-1796936469543 about 8. Across a workspace that was thousands of
 * tokens of the system prompt, which a local model's small window cannot spare.
 * The prompt shows these short ids instead, and every tool call is passed
 * through resolveArgs, which swaps a short id back for the real one.
 *
 * An alias is permanent: it is handed out once and saved, and never reused, so
 * "w3" in an old conversation still means the workflow it meant then, after a
 * restart or after other workflows are deleted. A deleted target simply stops
 * resolving and the tool reports it as not found.
 *
 * Real ids keep working everywhere; tool results still carry them.
 */

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'ternlux-short-ids.json';
const KINDS = { connection: 'c', workflow: 'w' };
const ALIAS_RE = /^\s*([cw])(\d+)\s*$/i;

// Argument names that carry a connection or workflow reference. A short id is
// only swapped under these keys, so a table or column that happens to be called
// "c1" is left alone.
const ID_KEYS = new Set(['id', 'connection', 'connectionId', 'workflowId', 'workflow']);

let state = null; // { next: { c, w }, byAlias: { c1: realId }, byId: { 'c:realId': 'c1' } }
let filePath;
let dirty = false;

function defaultPath() {
  try {
    const { app } = require('electron');
    return path.join(app.getPath('userData'), FILE_NAME);
  } catch (_err) {
    return null; // tests and scripts: kept in memory only
  }
}

function load() {
  if (state) return state;
  state = { next: { c: 1, w: 1 }, byAlias: {}, byId: {} };
  if (filePath === undefined) filePath = defaultPath();
  if (!filePath) return state;
  try {
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const [alias, id] of Object.entries(saved.byAlias || {})) {
      const m = ALIAS_RE.exec(alias);
      if (!m || typeof id !== 'string') continue;
      const kind = m[1].toLowerCase();
      const key = `${kind}${Number(m[2])}`;
      state.byAlias[key] = id;
      state.byId[`${kind}:${id}`] = key;
      state.next[kind] = Math.max(state.next[kind], Number(m[2]) + 1);
    }
  } catch (_err) { /* no file yet, or unreadable: start fresh */ }
  return state;
}

/** The short id for a connection or workflow, handing out a new one if needed. */
function shortId(kind, id) {
  const prefix = KINDS[kind];
  if (!prefix) throw new Error(`Unknown short-id kind: ${kind}`);
  if (id === null || id === undefined || id === '') return id;
  const s = load();
  const key = `${prefix}:${id}`;
  if (s.byId[key]) return s.byId[key];
  const alias = `${prefix}${s.next[prefix]++}`;
  s.byAlias[alias] = String(id);
  s.byId[key] = alias;
  dirty = true;
  return alias;
}

/** Writes newly handed-out ids to disk. Called once per snapshot, not per id. */
function save() {
  if (!dirty || !filePath) return;
  try {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ byAlias: state.byAlias }));
    fs.renameSync(tmp, filePath);
    dirty = false;
  } catch (err) {
    console.warn('[shortIds] Could not save short ids:', err.message);
  }
}

/** The real id behind a short id, or null when it isn't one (or is unknown). */
function resolve(value) {
  const m = typeof value === 'string' ? ALIAS_RE.exec(value) : null;
  if (!m) return null;
  return load().byAlias[`${m[1].toLowerCase()}${Number(m[2])}`] || null;
}

/** A copy of a tool call's arguments with short ids swapped for real ones, at any depth. */
function resolveArgs(value, key = null) {
  if (typeof value === 'string') {
    return key && ID_KEYS.has(key) ? (resolve(value) || value) : value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveArgs(v, key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveArgs(v, k);
    return out;
  }
  return value;
}

/** Tests only: start over, optionally backed by a file. */
function _reset(file = null) {
  state = null;
  dirty = false;
  filePath = file;
}

module.exports = { shortId, save, resolve, resolveArgs, _reset };
