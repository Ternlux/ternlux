/**
 * The one HTTP client generated code gets: `ctx.axios`.
 *
 * It is a real axios instance, so `ctx.axios.get(...)`, `ctx.axios(config)`,
 * `ctx.axios.post(...)` and `ctx.axios.create(...)` all work as code expects,
 * but every request it sends is written to the execution the code is running
 * under: method, URL, query parameters, the body's shape, the status and how
 * long it took.
 *
 * What is never written:
 *   - any value saved in a connection's credentials — every connection's, not
 *     only the ones the code asked for — and any value ctx.apiCredentials
 *     handed out this run (an OAuth token refreshed a moment ago). Each is
 *     replaced wherever it appears: user info, path, query string, parameter,
 *     body, error message, plain or URL-encoded. Matching is on the value,
 *     never on what a field is called;
 *   - header values. Only header names are logged: headers are where most APIs
 *     take their key, and a deny-list on header names would leak the first
 *     custom one.
 *
 * Logging must never fail a request, so every step of it is wrapped.
 */

const REDACTED = '[redacted]';
const MAX_JSON_CHARS = 1500;
const MAX_URL_CHARS = 1000;

/**
 * @param {...Iterable<string>} sources Values to take out: what
 *   ctx.apiCredentials handed out this run, and every value saved in any
 *   connection's credentials. Read each time, so values added later count.
 */
function makeRedactor(...sources) {
  const values = () => {
    const out = [];
    const all = new Set();
    for (const src of sources) for (const v of src || []) all.add(v);
    for (const v of all) {
      const s = v == null ? '' : String(v);
      // A one- or two-character "secret" would blank out half the log.
      if (s.length < 4) continue;
      out.push(s);
      // As it may travel in a URL or a form body.
      const enc = encodeURIComponent(s);
      if (enc !== s) out.push(enc);
      const form = enc.replace(/%20/g, '+');
      if (form !== enc) out.push(form);
      const uri = encodeURI(s);
      if (uri !== s && uri !== enc) out.push(uri);
    }
    // Longest first, so a secret that contains another is replaced whole.
    return out.sort((a, b) => b.length - a.length);
  };

  const redactString = (str) => {
    let out = String(str);
    for (const s of values()) {
      if (out.includes(s)) out = out.split(s).join(REDACTED);
    }
    return out;
  };

  const redactValue = (value, depth = 0) => {
    if (value == null) return value;
    if (typeof value === 'string') return redactString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (depth > 6) return '[…]';
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      return `[binary ${value.byteLength} bytes]`;
    }
    if (Array.isArray(value)) {
      const items = value.slice(0, 20).map((v) => redactValue(v, depth + 1));
      if (value.length > 20) items.push(`… ${value.length - 20} more`);
      return items;
    }
    if (typeof value === 'object') {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        if (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) {
          return redactValue(Object.fromEntries(value.entries()), depth);
        }
        return `[${(value.constructor && value.constructor.name) || 'object'}]`;
      }
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[redactString(k)] = redactValue(v, depth + 1);
      }
      return out;
    }
    return `[${typeof value}]`;
  };

  /** The URL with credentials taken out of the user info, path and query. */
  const redactUrl = (raw) => {
    const text = String(raw || '');
    try {
      const u = new URL(text);
      // Sign-in details in the URL itself are dropped, saved or not.
      u.username = '';
      u.password = '';
      // Redacted as sent (the encoded forms are in the list), then decoded
      // for reading — and redacted again, for a value that only shows decoded.
      const sent = redactString(u.toString());
      let readable = sent;
      try { readable = decodeURI(sent); } catch (_) { /* keep it encoded */ }
      return redactString(readable);
    } catch (_) {
      return redactString(text);
    }
  };

  return { redactString, redactValue, redactUrl };
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max)}… [${s.length - max} more characters]` : s;
}

function toJson(value) {
  try { return clip(JSON.stringify(value), MAX_JSON_CHARS); } catch (_) { return '[unserialisable]'; }
}

function fullUrl(config) {
  const url = String(config.url || '');
  const base = String(config.baseURL || '');
  if (!base || /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  return `${base.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
}

function headerNames(headers) {
  if (!headers) return [];
  const plain = typeof headers.toJSON === 'function' ? headers.toJSON() : headers;
  const skip = new Set(['common', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
  return Object.keys(plain || {}).filter((k) => !skip.has(k.toLowerCase()));
}

function bodyForLog(data, redactValue) {
  if (data == null || data === '') return null;
  if (typeof data === 'string') {
    try { return toJson(redactValue(JSON.parse(data))); } catch (_) { return clip(redactValue(data), MAX_JSON_CHARS); }
  }
  return toJson(redactValue(data));
}

function responseSize(res) {
  const len = res && res.headers && (res.headers['content-length'] || (typeof res.headers.get === 'function' && res.headers.get('content-length')));
  if (len) return Number(len);
  const d = res && res.data;
  if (d == null) return null;
  if (typeof d === 'string') return d.length;
  if (Buffer.isBuffer(d) || ArrayBuffer.isView(d)) return d.byteLength;
  return null;
}

/**
 * Build the logged client.
 * @param {Function} axios      The axios module from the helpers bundle.
 * @param {object}   opts
 * @param {Set<string>} [opts.secrets] Values ctx.apiCredentials handed out.
 *   Read at log time, so credentials resolved after this is built still count.
 * @param {string[]}    [opts.saved]   Every value saved in any connection's
 *   credentials (helpers.savedCredentialValues).
 * @param {Function} [opts.logStep] (level, message, detail) — the host's
 *   execution logger. Without it requests run and nothing is written.
 * @param {object}   [defaults] Instance defaults, for ctx.axios.create().
 */
function createLoggedHttp(axios, { secrets = null, saved = null, logStep = null } = {}, defaults = {}) {
  if (!axios || typeof axios.create !== 'function') return axios || null;
  const instance = axios.create(defaults);
  const { redactString, redactValue, redactUrl } = makeRedactor(secrets, saved);

  const write = (level, message, detail) => {
    if (typeof logStep !== 'function') return;
    try { logStep(level, message, detail); } catch (_) { /* never fail a request over a log line */ }
  };

  const describe = (config) => {
    const method = String(config.method || 'get').toUpperCase();
    const url = clip(redactUrl(fullUrl(config)), MAX_URL_CHARS);
    const params = config.params && typeof config.params === 'object' && Object.keys(config.params).length
      ? toJson(redactValue(config.params))
      : null;
    const body = bodyForLog(config.data, redactValue);
    const headers = headerNames(config.headers);
    return { method, url, params, body, headers: headers.length ? headers.join(', ') : null };
  };

  instance.interceptors.request.use((config) => {
    try { config.__tlStarted = Date.now(); } catch (_) { /* frozen config */ }
    return config;
  });

  instance.interceptors.response.use(
    (res) => {
      try {
        const config = res.config || {};
        const d = describe(config);
        write('info', `${d.method} ${d.url} → ${res.status}`, {
          kind: 'http',
          method: d.method,
          url: d.url,
          params: d.params,
          body: d.body,
          headers: d.headers,
          status: res.status,
          bytes: responseSize(res),
          durationMs: config.__tlStarted ? Date.now() - config.__tlStarted : null,
        });
      } catch (_) { /* see write */ }
      return res;
    },
    (err) => {
      try {
        const config = (err && err.config) || {};
        const d = describe(config);
        const status = err && err.response ? err.response.status : null;
        write('error', `${d.method} ${d.url} → ${status || 'failed'}`, {
          kind: 'http',
          method: d.method,
          url: d.url,
          params: d.params,
          body: d.body,
          headers: d.headers,
          status,
          error: clip(redactString((err && err.message) || 'request failed'), 500),
          durationMs: config.__tlStarted ? Date.now() - config.__tlStarted : null,
        });
      } catch (_) { /* see write */ }
      return Promise.reject(err);
    },
  );

  // ctx.axios.create(...) must stay logged too, or it is a way around the log.
  instance.create = (cfg = {}) => createLoggedHttp(axios, { secrets, saved, logStep }, { ...defaults, ...cfg });
  for (const key of ['isAxiosError', 'isCancel', 'CancelToken', 'AxiosError', 'AxiosHeaders', 'all', 'spread', 'toFormData', 'formToJSON', 'HttpStatusCode']) {
    if (axios[key] !== undefined && instance[key] === undefined) instance[key] = axios[key];
  }
  return instance;
}

module.exports = { createLoggedHttp, makeRedactor, REDACTED };
