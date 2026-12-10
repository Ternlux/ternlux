/**
 * REST API (OAuth 2.0) — any HTTP API that signs in with the OAuth 2.0
 * authorization-code flow, for services Ternlux has no connector for.
 *
 * The user brings their own OAuth app: they enter its authorize and token
 * URLs, scopes, client id and secret, then press Authorize. Everything after
 * that is the generic flow in lib/apiConnectors — the tokens go to the
 * encrypted store, the access token is refreshed before each run, and the
 * generated request code reaches it as {{ACCESS_TOKEN}}.
 *
 * There is no fixed endpoint list. What the API offers comes from the user's
 * "Endpoints" notes on the connection, which the request prompts include.
 */

const axios = require('axios');

const trimUrl = (v) => String(v || '').trim().replace(/\/+$/, '');
const scopeList = (v) => String(v || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
const said = (data) => {
  if (!data) return '';
  if (typeof data === 'string') return data.slice(0, 200);
  const t = data.error_description || data.message || data.error || data.detail;
  return String(typeof t === 'string' ? t : JSON.stringify(data)).slice(0, 200);
};

module.exports = {
  type: 'connector',
  id: 'rest-api-oauth',
  name: 'REST API (OAuth 2.0)',
  icon: './icon.svg',
  dbCategory: 'API',

  oauth: {
    authorizeUrl: (config) => String(config.authorizeUrl || '').trim(),
    tokenUrl: (config) => String(config.tokenUrl || '').trim(),
    scopes: (config) => scopeList(config.scopes),
    // Providers accept a PKCE challenge even when they don't require it, and
    // it is what a desktop app should send.
    pkce: true,
    clientIdHelp: 'From the OAuth app you registered with the API provider.',
  },

  // The base URL is the user's, so the generated code always starts from it.
  apiBaseUrl: (config) => trimUrl(config.baseUrl),

  apiReference: {
    title: 'REST API (OAuth 2.0)',
    // No endpoint list of its own: the form shows no endpoint picker, and the
    // single entries below only point the prompts at the user's notes.
    userDescribed: true,
    docsUrl: 'the user\'s endpoint notes on this connection',
    baseUrlPlaceholder: 'https://api.example.com/v1',
    headers: { Authorization: 'Bearer {accessToken}', Accept: 'application/json' },
    pagination: 'As the user\'s endpoint notes describe. If they do not say, fetch one page, look at the response for a next link, cursor or page count, and ask when it is unclear.',
    endpoints: [
      { method: 'GET', path: '(see the user\'s endpoint notes)', label: 'Whatever endpoint the user\'s notes and request name',
        rows: 'as the notes describe; otherwise the first array in the response' },
    ],
    notes: [
      'This is a custom API with no built-in reference. Use only the paths in the user\'s endpoint notes or request; never invent one.',
      'The access token is refreshed before each run. A 401 after that means the scopes or the OAuth app need fixing: say so, don\'t retry in a loop.',
    ],
    writes: {
      endpoints: [
        { method: 'POST', path: '(see the user\'s endpoint notes)', label: 'Create or update records as the user\'s notes describe', batch: 1, upsert: null,
          body: 'as the notes describe; ask when they do not' },
      ],
      notes: ['Use the write endpoints the user\'s notes describe (POST, PUT or PATCH). Ask for the body shape when the notes do not give it.'],
    },
  },

  /**
   * Checks the saved token works: a GET on the test path, or on the base URL
   * when there is none. A 404 on a bare base URL still proves the token was
   * accepted (it is the host saying there is nothing at /), so only 401/403
   * count as a failed sign-in.
   */
  async testConnection(config = {}) {
    if (!config.accessToken) {
      return { success: false, message: 'Press Authorize to sign in with your OAuth app first.' };
    }
    const base = trimUrl(config.baseUrl);
    if (!base) return { success: false, message: 'Enter the API\'s base URL.' };
    const testPath = String(config.testPath || '').trim();
    const url = /^https?:\/\//i.test(testPath) ? testPath : `${base}${testPath ? (testPath.startsWith('/') ? '' : '/') + testPath : ''}`;
    try {
      const res = await axios.get(url, {
        headers: { Authorization: `Bearer ${config.accessToken}`, Accept: 'application/json' },
        timeout: 15000,
        validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300) return { success: true, message: `Signed in. ${url} answered HTTP ${res.status}.` };
      if (res.status === 401 || res.status === 403) {
        return { success: false, message: `The API refused the token (HTTP ${res.status})${said(res.data) ? `: ${said(res.data)}` : ''}. Check the scopes.` };
      }
      if (!testPath) {
        return { success: true, message: `Signed in. The base URL answered HTTP ${res.status}; add a test path to check a real endpoint.` };
      }
      return { success: false, message: `${url} answered HTTP ${res.status}${said(res.data) ? `: ${said(res.data)}` : ''}.` };
    } catch (err) {
      return { success: false, message: `Could not reach the API: ${err.message}` };
    }
  },

  configSchema: {
    fields: [
      { name: 'baseUrl', type: 'string', label: 'Base URL', placeholder: 'https://api.example.com/v1', required: true, sensitive: false,
        helpText: 'Every request starts from this URL. The generated code reaches it as {{BASE_URL}}.' },
      { name: 'authorizeUrl', type: 'string', label: 'Authorization URL', placeholder: 'https://example.com/oauth/authorize', required: true, sensitive: false,
        helpText: 'Where the sign-in page is. The provider\'s OAuth docs list it, often as "authorization endpoint".' },
      { name: 'tokenUrl', type: 'string', label: 'Token URL', placeholder: 'https://example.com/oauth/token', required: true, sensitive: false,
        helpText: 'Where the code is traded for tokens, and where tokens are refreshed.' },
      { name: 'scopes', type: 'string', label: 'Scopes', placeholder: 'read write offline_access', required: false, sensitive: false,
        helpText: 'Separated by spaces or commas. Include the provider\'s offline scope (often offline_access) to get a refresh token.' },
      { name: 'testPath', type: 'string', label: 'Test path', placeholder: '/me', required: false, sensitive: false,
        helpText: 'Optional. A GET endpoint that Test connection calls to check the token, such as /me or /users/current.' },
      { name: 'endpointNotes', type: 'textarea', label: 'Endpoints', rows: 5, required: false, sensitive: false,
        placeholder: 'GET /orders — list of orders, rows in `data`, ?page=N for paging\nGET /customers/{id} — one customer\nPOST /invoices — create an invoice, body { customer_id, amount }',
        helpText: 'Describe the endpoints you want to use: path, what each returns, where the rows are, how paging works. '
          + 'The assistant reads this when it writes the request, so it guesses less. Don\'t put keys or tokens here; this text is not encrypted.' },
    ],
  },

  metadata: {
    displayName: 'REST API (OAuth 2.0)',
    description: 'Any REST API that signs in with OAuth 2.0. Bring your own OAuth app and describe its endpoints.',
    version: '1.0.0',
    author: 'Ternlux',
  },
};
