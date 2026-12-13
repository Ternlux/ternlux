/**
 * Compile a generated `async function transform(records, ctx)`.
 *
 * Generated code has one way to the network, `ctx.axios` (lib/http.js), which
 * logs every request. Before this it was compiled with `eval` inside this
 * module, so it could also `require('https')`, call the global `fetch`, or read
 * `process.env` — and none of that would show in the execution log.
 *
 * Two layers close those doors:
 *   1. A check of the source that refuses the usual ways out (require, import,
 *      fetch, process, globalThis, the Function constructor, …) with a message
 *      saying what to use instead. String and comment text is ignored, so a
 *      log message that mentions "fetch(" does not trip it.
 *   2. The function is built with `new Function` in the global scope rather
 *      than `eval` in this module, so `require`, `module` and `__dirname` do
 *      not exist for it; the network and process globals are shadowed by
 *      parameters set to undefined; and it is called with an empty `this`, so
 *      sloppy-mode `this` is not the global object.
 *
 * This runs in the app's own process, and it is a guard for code the user
 * reads and approves, not an isolation boundary against code written to escape.
 */

// Names the function sees as undefined.
const SHADOWED = [
  'require', 'module', 'exports', '__dirname', '__filename',
  'process', 'global', 'globalThis', 'window', 'self',
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'navigator',
  'Request', 'Response', 'Headers',
  'eval', 'importScripts', 'Deno', 'Bun',
];

const RULES = [
  [/(?<![\w$.])require\s*\(/, 'require() is not available. Use the ctx helpers; HTTP goes through ctx.axios.'],
  [/(?<![\w$.])import\s*\(|^\s*import\s[\w{*]/m, 'import is not available. Use the ctx helpers; HTTP goes through ctx.axios.'],
  [/(?<![\w$.])fetch\s*\(/, 'fetch() is not available. Make HTTP requests with ctx.axios.'],
  [/(?<![\w$.])(XMLHttpRequest|WebSocket|EventSource)\b/, 'Only ctx.axios can make network requests.'],
  [/(?<![\w$.])process\s*(\.|\[)/, 'process is not available to generated code.'],
  [/(?<![\w$.])(globalThis|global)\s*(\.|\[)/, 'The global object is not available to generated code.'],
  [/(?<![\w$.])(new\s+)?Function\s*\(/, 'The Function constructor is not available to generated code.'],
  [/(?<![\w$.])eval\s*\(/, 'eval is not available to generated code.'],
  [/\.\s*constructor\b|\[\s*constructor\s*\]/, 'Reaching .constructor is not allowed in generated code.'],
  [/__proto__|\.\s*(mainModule|binding|dlopen)\b/, 'That property is not allowed in generated code.'],
  [/\bchild_process\b|\bworker_threads\b/, 'Starting processes or threads is not allowed in generated code.'],
];

// The word "constructor" as a string reaches it too: obj['constructor'].
const STRING_RULES = [
  [/(['"`])constructor\1/, 'Reaching .constructor is not allowed in generated code.'],
];

/**
 * The source with comments removed and the text of '…' and "…" strings
 * blanked. Template literals are kept, since `${…}` inside them is code.
 */
function codeOnly(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i += 1;
    } else if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
    } else if (c === '\'' || c === '"') {
      i += 1;
      while (i < n && src[i] !== c && src[i] !== '\n') i += (src[i] === '\\' ? 2 : 1);
      i += 1;
      out += `${c}${c}`;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Throw with a plain reason when the source uses a way out of ctx. */
function checkSource(src) {
  const code = codeOnly(String(src || ''));
  for (const [re, reason] of RULES) {
    if (re.test(code)) throw new Error(reason);
  }
  for (const [re, reason] of STRING_RULES) {
    if (re.test(String(src || ''))) throw new Error(reason);
  }
}

const EMPTY_THIS = Object.freeze(Object.create(null));

/**
 * Compile `source` into a function, or throw.
 * The returned function is called as fn(records, ctx) like before, with an
 * empty `this`.
 */
function compileTransform(source) {
  checkSource(source);
  let fn;
  try {
    // eslint-disable-next-line no-new-func
    const factory = new Function(...SHADOWED, `return (${source}\n);`);
    fn = factory.call(EMPTY_THIS, ...SHADOWED.map(() => undefined));
  } catch (err) {
    throw new Error(`Failed to compile transform function: ${err.message}`);
  }
  if (typeof fn !== 'function') throw new Error('Compiled transform is not a function');
  return (records, ctx) => fn.call(EMPTY_THIS, records, ctx);
}

module.exports = { compileTransform, checkSource, codeOnly, SHADOWED };
