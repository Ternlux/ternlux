/**
 * The MCP server's place in the app: its settings, its tools, its lifecycle.
 *
 * ./server.js is the protocol and knows nothing about Ternlux. This file says
 * which tools exist (built from the same helper bundle the JavaScript skill's
 * `ctx` is built from, and the chat's local-file tools), keeps the on/off
 * switch, port, token and access level in userData, and starts or stops the
 * server.
 *
 * Access levels — the user picks one in Settings → MCP server:
 *
 *   schema   list_connections, get_tables, get_columns, and find_files (file
 *            names, dates and column names — no rows)
 *   data     + run_query with read-only SQL on any connection, and
 *            search_files (rows inside local files)
 *   code     + run_javascript, the client's own JavaScript, and
 *            run_workflow, a run of one of the user's saved workflows
 *
 * run_query goes through the chat's read-only guard (`readOnlyQuery`), so a
 * statement that changes data is refused whatever the access level.
 *
 * At `code`, every run_javascript and run_workflow call waits for the user to
 * click Run in Ternlux (./approvals.js). The code's ctx.runQuery is read-only,
 * but the code itself runs in the app, and a workflow does whatever its steps
 * do — outputs included — so the approval is the real gate.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createMcpServer } = require('./server');
const fileTools = require('../chat/fileTools');
const { createApprovals } = require('./approvals');

const SETTINGS_FILE = 'ternlux-mcp.json';
const DEFAULT_PORT = 4319;
// Ordered narrowest first; each level includes everything before it.
const ACCESS_LEVELS = ['schema', 'data', 'code'];
const DEFAULT_ACCESS = 'schema';

let running = null; // { server, port }
let deps = null; // { buildHelpers, readOnlyQuery, lookup, runCode, workflows, approvals, getUserDataDir, version }
let lastClient = ''; // the name the last connecting app gave, for the approval card

const settingsPath = () => path.join(deps.getUserDataDir(), SETTINGS_FILE);
const newToken = () => crypto.randomBytes(32).toString('base64url');

function readSettings() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); } catch (_) { /* first run */ }
  return {
    enabled: saved.enabled === true,
    port: Number.isInteger(saved.port) && saved.port > 0 && saved.port < 65536 ? saved.port : DEFAULT_PORT,
    token: typeof saved.token === 'string' && saved.token.length >= 32 ? saved.token : newToken(),
    // Anything unknown — including 'model' from pre-release builds that had a
    // data-model level — falls back to the narrowest level.
    access: ACCESS_LEVELS.includes(saved.access) ? saved.access : DEFAULT_ACCESS,
  };
}

/** Does the current access level include `level`? */
const allows = (level, access = readSettings().access) => ACCESS_LEVELS.indexOf(access) >= ACCESS_LEVELS.indexOf(level);

function writeSettings(settings) {
  // The token is a credential for this machine's databases: owner-only file.
  fs.writeFileSync(settingsPath(), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

const idOf = (connection) => String(connection.id || connection._id || '');

const FILE_FILTERS = {
  connection: { type: 'string', description: 'Only this folder or file connection (name or id).' },
  name: { type: 'string', description: 'File path filter: a substring, or a glob like "**/2026/*.csv".' },
  format: { type: 'string', enum: ['csv', 'xlsx', 'excel', 'json', 'parquet', 'avro'] },
  modified_after: { type: 'string', description: 'ISO date, e.g. 2026-11-01.' },
  modified_before: { type: 'string', description: 'ISO date.' },
};

const RUN_QUERY_DESCRIPTION = [
  'Read rows from a saved connection. READ-ONLY: SQL SELECT / WITH…SELECT / SHOW / EXPLAIN / DESCRIBE, MongoDB',
  'find / count / aggregate (no $out or $merge), vector count / list / fetch. Anything that changes data is refused;',
  'changes only happen when a workflow built in Ternlux runs. `limit` rows come back (default 50, no maximum), with',
  'rowCount (rows the query matched) and truncated: true when it matched more. Every row you ask for comes back into',
  'your context, so ask for what you need: aggregate in the query, add a LIMIT so the database stops early, and run a',
  'count first when a result may be large. The query by connection type:',
  '• SQL databases and local files (DuckDB): a SQL string in that database\'s dialect. For a folder or file connection,',
  '  use the table name find_files or get_tables returned — not the connection name.',
  '• MongoDB: a JSON object. {"collection":"orders","filter":{"status":"paid"},"sort":{"createdAt":-1},',
  '  "projection":{"total":1},"limit":20} finds;',
  '  {"collection":"orders","operation":"count","filter":{}} counts;',
  '  {"collection":"orders","operation":"aggregate","pipeline":[{"$group":{"_id":"$status","n":{"$sum":1}}}]}',
  '  aggregates. Not shell syntax like db.orders.find().',
  '• Google Sheets: {"spreadsheet":"<id or link>","tab":"<tab>","sql":"SELECT … FROM sheet"} — full SQL over every row',
  '  of a local copy, the tab being the table `sheet`. get_tables lists spreadsheets; omit "tab" to list tabs, "sql"',
  '  for the first rows. If the result has `freshness`, say in one line where it came from and how fresh it is',
  '  ("From Leads, edited 10:42, read 2 min ago"); if `stale`, say the sheet was unreachable and rows may be old.',
  '• LanceDB: {"operation":"count","tableName":"<t>"} (optional "filter": a SQL where-clause), or',
  '  {"operation":"list","tableName":"<t>","limit":20} for rows.',
  '• Pinecone: {"operation":"count","indexName":"<i>","namespace":"<ns>"}, {"operation":"list","indexName","namespace",',
  '  "limit"} to show records, {"operation":"fetch","indexName","namespace","ids":[…]}. "query" needs a vector.',
].join('\n');

/** Workflows can hold a sample row per node; without data access, leave rows out. */
function withoutSampleRows(value) {
  if (Array.isArray(value)) return value.map(withoutSampleRows);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'sampleData' || key === 'sampleRows') continue;
    out[key] = withoutSampleRows(v);
  }
  return out;
}

/** Every tool, tagged with the lowest access level that includes it. */
function allTools() {
  const helpers = () => deps.buildHelpers();
  const connectionArg = { type: 'string', description: 'Connection name or id, from list_connections.' };

  return [
    {
      level: 'schema',
      name: 'list_connections',
      description: 'The connections saved in Ternlux: id, name, dbType, category and type. No credentials. Call this '
        + 'first. A folder connection is a directory whose CSV, Excel, JSON, Parquet and Avro files, and the tables in its SQLite and '
        + 'DuckDB files (at any depth, including files added later), are its tables. The table name is NOT the connection name: call get_tables '
        + '(or find_files for local files) before querying rather than guessing.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => (await helpers()).connections.map((c) => ({
        id: idOf(c),
        name: c.name,
        dbType: c.dbType,
        dbCategory: c.dbCategory || null,
        connectionType: c.connectionType || null,
        ...(c.fileType === 'folder' || c.fileInfo?.isFolder ? { folder: true } : {}),
      })),
    },
    {
      level: 'schema',
      name: 'get_tables',
      description: 'List the tables (or collections) of a saved connection. For a local file the table is often '
        + 'not the connection name (a connection "orders" may hold "orders_Sheet1"); use the exact name returned. '
        + 'For Google Sheets it lists the account\'s spreadsheets (id and name).',
      inputSchema: { type: 'object', properties: { connection: connectionArg }, required: ['connection'], additionalProperties: false },
      run: async (args) => (await helpers()).getTables(args.connection),
    },
    {
      level: 'schema',
      name: 'get_columns',
      description: 'List the columns of a table, with their types. Use the table name from get_tables or '
        + 'find_files.',
      inputSchema: {
        type: 'object',
        properties: { connection: connectionArg, table: { type: 'string' }, schema: { type: 'string' } },
        required: ['connection', 'table'],
        additionalProperties: false,
      },
      run: async (args) => (await helpers()).getColumns(args.connection, args.table, args.schema || null),
    },
    {
      level: 'schema',
      name: 'find_files',
      description: 'Find files in the user\'s folder and local-file connections, at any depth, including files saved '
        + 'after the connection was added — by path, format, modified date or column name. Newest first; reads no '
        + 'rows. Use it FIRST when the user mentions a file, a period ("last week\'s export") or a kind of data '
        + '("the vendor list", column: "email") instead of opening connections one by one. Each match gives the '
        + 'table name get_columns and run_query use on that connection. A folder\'s tables are named after each '
        + 'file\'s path inside it ("sales/q3/invoices.csv" → sales_q3_invoices; a name starting with a digit gets '
        + '"t_"; a workbook sheet is <file>__<sheet>).',
      inputSchema: {
        type: 'object',
        properties: {
          ...FILE_FILTERS,
          column: { type: 'string', description: 'Keep files with a column whose name contains this.' },
          limit: { type: 'number' },
        },
        additionalProperties: false,
      },
      run: async (args) => {
        // Data files only: code files are read by the in-app assistant, not over MCP.
        const found = await fileTools.findFiles((await helpers()).connections, args, { code: false });
        // The shared hint points at run_query / search_files; without data
        // access those tools are not offered, so point at get_columns instead.
        if (found && found.hint && !allows('data')) {
          found.hint = 'See a file\'s columns with get_columns on its connection and table. Reading rows needs data '
            + 'access, which the user can allow in Ternlux \u2192 Settings \u2192 MCP server.';
        }
        return found;
      },
    },
    {
      level: 'data',
      name: 'search_files',
      description: 'Search inside the user\'s local files (CSV, Excel, JSON, Parquet, Avro) for rows containing a '
        + 'value, case-insensitive. Each match names connection › file › sheet › row and includes the row. Use it to '
        + 'locate a record from a detail the user remembers (a company, an ID, an email), then query that file with '
        + 'run_query for the full answer. Bounded: narrow with name / format / a date when it says it stopped early. '
        + 'If it returns `unreadable` files, tell the user and name them — the value may be in a file that could not '
        + 'be read, so "not found" is not the whole answer.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          ...FILE_FILTERS,
          column: { type: 'string', description: 'Only search columns whose names contain this.' },
          limit: { type: 'number' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      run: async (args) => fileTools.searchFiles((await helpers()).connections, args, { code: false }),
    },
    {
      level: 'data',
      name: 'run_query',
      description: RUN_QUERY_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          connection: connectionArg,
          query: {
            type: 'string',
            description: 'SQL text for SQL databases and local files; a JSON object (as text) for MongoDB, Google '
              + 'Sheets, LanceDB and Pinecone — see the tool description.',
          },
          limit: { type: 'number', description: 'Rows to return. Default 50, no maximum.' },
        },
        required: ['connection', 'query'],
        additionalProperties: false,
      },
      run: async (args) => {
        if (!allows('data')) {
          throw new Error('Reading data is not allowed at this access level. The user can allow it in Ternlux → Settings → MCP server.');
        }
        return deps.readOnlyQuery(await helpers(), args);
      },
    },
    ...lookupTools(helpers),
  ];
}

/**
 * Workflows, run history, docs and connection details — the chat's own
 * read-only lookups (deps.lookup). Nothing here writes or runs anything.
 */
function lookupTools(helpers) {
  const look = (name) => async (args) => {
    const result = await deps.lookup(name, await helpers(), args || {});
    return allows('data') ? result : withoutSampleRows(result);
  };
  const obj = (properties = {}, required = []) => ({
    type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false,
  });
  return [
    {
      level: 'schema',
      name: 'list_docs',
      description: 'The Ternlux documentation index: how nodes, connectors, triggers, the chat and the app work, and '
        + 'how to set up each vendor connection. Read the matching doc with read_doc before answering a how-to '
        + 'question about Ternlux; don\'t answer from memory.',
      inputSchema: obj(),
      run: look('list_docs'),
    },
    {
      level: 'schema',
      name: 'read_doc',
      description: 'Read one Ternlux documentation file by the path list_docs gives (e.g. "nodes/join.md"). For setting '
        + 'up a vendor API connection (GitHub, HubSpot, Stripe, Shopify…) read plugins/connectors/api-presets/'
        + '<service>.md; for an OAuth connector (Salesforce, Google Ads, Meta Ads…) read '
        + 'plugins/connectors/oauth-connectors/<id>.md, and give its steps.',
      inputSchema: obj({ path: { type: 'string', description: 'Path relative to the docs root.' } }, ['path']),
      run: look('read_doc'),
    },
    {
      level: 'schema',
      name: 'list_workflows',
      description: 'Every saved workflow (pipeline): id, name, type, node count and last run.',
      inputSchema: obj(),
      run: look('list_workflows'),
    },
    {
      level: 'schema',
      name: 'get_workflow',
      description: 'One workflow\'s nodes and edges, slimmed. A large workflow comes back as an outline — each node\'s '
        + 'id, type and a one-line description, with `_trimmed: true`; then call get_workflow_nodes for the nodes '
        + 'that matter.',
      inputSchema: obj({ id: { type: 'string', description: 'Workflow id, from list_workflows.' } }, ['id']),
      run: look('get_workflow'),
    },
    {
      level: 'schema',
      name: 'get_workflow_nodes',
      description: 'Full config (code, settings, schemas) of specific nodes of one workflow. Use after a trimmed '
        + 'get_workflow; pass only the node ids you need.',
      inputSchema: obj({
        workflowId: { type: 'string' },
        nodeIds: { type: 'array', items: { type: 'string' } },
      }, ['workflowId', 'nodeIds']),
      run: look('get_workflow_nodes'),
    },
    {
      level: 'schema',
      name: 'get_connection',
      description: 'Details of one saved connection, by id or name: type, host, database, file path and, for an API '
        + 'connection, the base URL and the NAMES of its saved keys. Secret values are never included.',
      inputSchema: obj({ id: { type: 'string', description: 'Connection id or name.' } }, ['id']),
      run: look('get_connection'),
    },
    {
      level: 'schema',
      name: 'list_executions',
      description: 'Recent workflow runs, newest first: status, duration, what started it, and the error if one '
        + 'failed. Use to answer "did it run?" / "why did it fail?", then get_execution for the logs.',
      inputSchema: obj({
        limit: { type: 'number', description: 'Default 20, max 50.' },
        workflowId: { type: 'string', description: 'Only this workflow.' },
      }),
      run: look('list_executions'),
    },
    {
      level: 'schema',
      name: 'list_dashboards',
      description: 'Every Ternlux dashboard: saved in the Dashboards tab (`saved`) or built in a chat and not saved '
        + '(`inChats`) — id, title, section headings, KPI names and when the data was pulled. No values.',
      inputSchema: obj(),
      run: look('list_dashboards'),
    },
    {
      level: 'data',
      name: 'get_dashboard',
      description: 'One dashboard in full: KPI values and % changes, written findings, charts, each dataset\'s columns '
        + 'and first rows, and the analysis code behind it. If `textOlderThanData` is true, the findings predate the '
        + 'current numbers. Needs data access.',
      inputSchema: obj({
        id: { type: 'string', description: 'Dashboard id, from list_dashboards.' },
        rows: { type: 'number', description: 'Rows per dataset. Default 20, max 200.' },
      }, ['id']),
      run: look('get_dashboard'),
    },
    {
      level: 'data',
      name: 'get_execution',
      description: 'One run in full, including each node\'s logs, row counts and errors. Logs can contain rows, so this '
        + 'needs data access.',
      inputSchema: obj({ id: { type: 'string', description: 'Execution id, from list_executions.' } }, ['id']),
      run: look('get_execution'),
    },
  ];
}

/** The tools the current access level allows. */
function toolsNow() {
  const access = readSettings().access;
  return [...allTools(), codeTool(), workflowTool()].filter((tool) => allows(tool.level, access));
}

const CODE_DESCRIPTION = [
  'Run your own JavaScript in Ternlux, for what run_query alone can\'t do: combining several connections, calling',
  'a saved API connection with its credentials, reshaping or computing over rows. Nothing is saved.',
  '',
  'THE USER APPROVES EVERY RUN: Ternlux shows them your code and `explanation`, and it runs only if they click',
  'Run (they have 5 minutes). Write `explanation` as one or two plain sentences on what the code reads and',
  'does. If they decline, don\'t resend the same code — ask what they want instead. Keep the code short and',
  'readable; they have to understand it.',
  '',
  '`code` is ONE async function, with no imports:',
  '  async function transform(records, ctx) { … return rows; }   // rows: an array of objects',
  '`records` is []. Return at most what the user needs; the first 50 rows come back to you.',
  '',
  'ctx (all async unless noted):',
  '- ctx.connections (array, not async): [{ id, name, dbType, dbCategory }]',
  '- ctx.runQuery(connection, query) → rows. READ-ONLY: same query rules and formats as run_query (SQL text;',
  '  MongoDB / Google Sheets / vector JSON objects). Writes are refused. `connection` is a saved name or id.',
  '- ctx.getTables(connection), ctx.getColumns(connection, table, schema?)',
  '- ctx.apiCredentials(connection) → { baseUrl, params } for a saved API connection; `params` is keyed by the',
  '  EXACT key names the user saved (get_connection lists them as dbConfig.apiParamKeys). Values are decrypted',
  '  only while the code runs. Never put a literal key in the code, and never log or return a credential —',
  '  values are scrubbed from the result anyway.',
  '    const { baseUrl, params } = await ctx.apiCredentials(\'fixer trading API\');',
  '    const res = await ctx.axios.get(baseUrl + \'api/latest\', { params: { access_key: params[\'api key\'] } });',
  '- ctx.axios: axios, the only way to make HTTP requests (require, import, fetch and process are refused). Every request is logged in Ternlux. Leave gaps between calls; don\'t loop over an API.',
  '- ctx.askAi(prompt, opts?) / ctx.vectorize(texts): use the user\'s own AI provider — they fail if none is set',
  '  up in Ternlux, and they cost the user money; avoid them unless asked.',
  '- ctx.log(...args)',
  'Let a failed call throw; don\'t return rows of nulls for something that failed.',
].join('\n');

/** run_javascript — only at the "code" level, and every run is approved by the user. */
function codeTool() {
  const helpers = () => deps.buildHelpers();
  return {
    level: 'code',
    name: 'run_javascript',
    description: CODE_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'async function transform(records, ctx) { … return rows; }' },
        explanation: { type: 'string', description: 'What the code reads and does, in one or two plain sentences, for the user approving it.' },
      },
      required: ['code', 'explanation'],
      additionalProperties: false,
    },
    run: async (args) => {
      if (!allows('code')) {
        throw new Error('Running code is not allowed at this access level. The user can allow it in Ternlux \u2192 Settings \u2192 MCP server.');
      }
      const code = String(args.code || '').trim();
      if (!/^async\s+function\b|^async\s*\(/.test(code)) {
        throw new Error('code must be one async function: async function transform(records, ctx) { … return rows; }');
      }
      const verdict = await deps.approvals.request({ code, explanation: args.explanation, client: lastClient });
      if (verdict === 'declined') throw new Error('The user declined to run this code. Ask them what they want instead of sending it again.');
      if (verdict === 'timeout') throw new Error('The user did not approve the code within 5 minutes, so it did not run.');
      if (verdict === 'unavailable') throw new Error('Ternlux has no open window to ask the user in, so the code did not run. Ask them to open Ternlux.');
      if (verdict === 'busy') throw new Error('Several runs are already waiting for the user\'s approval. Wait for those first.');
      if (verdict !== 'approved') throw new Error('The code was not approved, so it did not run.');
      const title = `${lastClient || 'MCP client'}: ${String(args.explanation || '').trim()}`;
      return deps.runCode(await helpers(), code, { title });
    },
  };
}

const WORKFLOW_DESCRIPTION = [
  'Run one of the user\'s saved workflows in Ternlux, exactly as saved — the same as pressing Execute.',
  '',
  'THE USER APPROVES EVERY RUN: Ternlux shows them the workflow, its steps and your `reason`, and it runs only if',
  'they click Run (they have 5 minutes). Write `reason` as one plain sentence on why you want it run now. If they',
  'decline, don\'t ask again for the same run — ask what they want instead.',
  '',
  'A workflow can write data: its Output steps send rows wherever the user set them up. Find the workflow with',
  'list_workflows (and get_workflow to see its steps) first. `workflow` is its exact name or id.',
  '',
  'Waits for the run to finish, up to `wait_seconds` (default 120, max 600). A run still going after that keeps',
  'running in Ternlux; the result says so, with its execution id for get_execution.',
].join('\n');

const DEFAULT_WAIT_S = 120;
const MAX_WAIT_S = 600;

/** run_workflow — only at the "code" level, and every run is approved by the user. */
function workflowTool() {
  return {
    level: 'code',
    name: 'run_workflow',
    description: WORKFLOW_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { type: 'string', description: 'The workflow\'s exact name or id, from list_workflows.' },
        reason: { type: 'string', description: 'Why it should run now, in one plain sentence, for the user approving it.' },
        wait_seconds: { type: 'number', description: `How long to wait for the run to finish. Default ${DEFAULT_WAIT_S}, max ${MAX_WAIT_S}; 0 returns as soon as it starts.` },
      },
      required: ['workflow', 'reason'],
      additionalProperties: false,
    },
    run: async (args) => {
      if (!allows('code')) {
        throw new Error('Running workflows is not allowed at this access level. The user can allow it in Ternlux \u2192 Settings \u2192 MCP server.');
      }
      if (!deps.workflows) throw new Error('Running workflows is not available in this version of Ternlux.');
      const ref = String(args.workflow || '').trim();
      if (!ref) throw new Error('workflow is required: its exact name or id, from list_workflows.');
      const workflow = await deps.workflows.find(ref);
      if (!workflow) throw new Error(`No workflow named or with id "${ref}". Use list_workflows to see them.`);
      if (!workflow.startNodeId) throw new Error(`"${workflow.name}" has no start step, so it cannot be run.`);

      const reason = String(args.reason || '').trim();
      const verdict = await deps.approvals.request({
        kind: 'workflow',
        explanation: reason,
        client: lastClient,
        workflow: {
          id: workflow.id, name: workflow.name, description: workflow.description || '',
          steps: workflow.steps, writes: workflow.writes,
        },
      });
      if (verdict === 'declined') throw new Error('The user declined to run this workflow. Ask them what they want instead of asking again.');
      if (verdict === 'timeout') throw new Error('The user did not approve the run within 5 minutes, so the workflow did not run.');
      if (verdict === 'unavailable') throw new Error('Ternlux has no open window to ask the user in, so the workflow did not run. Ask them to open Ternlux.');
      if (verdict === 'busy') throw new Error('Several runs are already waiting for the user\'s approval. Wait for those first.');
      if (verdict !== 'approved') throw new Error('The run was not approved, so the workflow did not run.');

      let wait = Number(args.wait_seconds);
      if (!Number.isFinite(wait) || wait < 0) wait = DEFAULT_WAIT_S;
      wait = Math.min(wait, MAX_WAIT_S);
      return deps.workflows.run(workflow, {
        type: 'mcp',
        description: `${lastClient || 'MCP client'}: ${reason || 'no reason given'}`.slice(0, 300),
        client: lastClient || null,
      }, { waitMs: wait * 1000 });
    },
  };
}

async function stop() {
  if (!running) return;
  const { server } = running;
  running = null;
  await server.close();
}

async function start() {
  if (running) return;
  const settings = readSettings();
  const server = createMcpServer({
    getTools: toolsNow,
    getToken: () => readSettings().token,
    version: deps.version,
    onInitialize: (info) => { lastClient = String(info.title || info.name || '').slice(0, 80); },
  });
  const port = await server.listen(settings.port);
  running = { server, port };
}

function status(error = null) {
  const settings = readSettings();
  return {
    enabled: settings.enabled,
    running: !!running,
    port: running ? running.port : settings.port,
    url: `http://127.0.0.1:${running ? running.port : settings.port}/mcp`,
    token: settings.token,
    access: settings.access,
    error,
  };
}

/** Turn the server on or off, and remember the choice. */
async function setEnabled(enabled) {
  const settings = { ...readSettings(), enabled: !!enabled };
  writeSettings(settings);
  try {
    if (settings.enabled) await start(); else await stop();
    return status();
  } catch (err) {
    return status(err.code === 'EADDRINUSE'
      ? `Port ${settings.port} is already in use. Change "port" in ${SETTINGS_FILE}, or close whatever is using it.`
      : err.message);
  }
}

function setAccess(access) {
  if (!ACCESS_LEVELS.includes(access)) return status(`Unknown access level "${access}".`);
  writeSettings({ ...readSettings(), access });
  // Leaving the code level refuses anything still waiting for approval.
  if (access !== 'code' && deps.approvals) deps.approvals.declineAll();
  // Apps holding an event stream re-read their tool list now; others see the
  // change on their next connect.
  if (running) running.server.notifyToolsChanged();
  return status();
}

/** Replace the token; every client has to be given the new one. */
function rotateToken() {
  writeSettings({ ...readSettings(), token: newToken() });
  // A stream opened with the old token must not keep listening.
  if (running) running.server.closeStreams();
  return status();
}

/**
 * Wire the MCP server into the app. Call once at startup.
 *
 * @param {object}   options
 * @param {object}   options.ipcMain
 * @param {function} options.buildHelpers    () => the main-process helper bundle
 * @param {function} options.readOnlyQuery   (helpers, { connection, query, limit }) => rows; must refuse writes
 * @param {function} options.lookup          (name, helpers, args) => one of the chat's read-only lookups
 * @param {function} options.runCode         (helpers, code, { title }) => result of running approved client code
 * @param {object}   [options.workflows]     { find(ref) => workflow summary | null,
 *                                             run(workflow, triggerInfo, { waitMs }) => run result } — for run_workflow
 * @param {function} options.send            (channel, payload) => windows reached, for approval cards
 * @param {function} [options.alert]         (request) => void, to get the user's attention
 * @param {function} options.getUserDataDir
 * @param {string}   options.version
 */
function registerMcp({ ipcMain, buildHelpers, readOnlyQuery, lookup, runCode, workflows = null, send, alert, getUserDataDir, version }) {
  const approvals = createApprovals({ send, alert });
  deps = { buildHelpers, readOnlyQuery, lookup, runCode, workflows, approvals, getUserDataDir, version };
  // Settle the token once, so the one shown to the user is the one that is checked.
  if (!fs.existsSync(settingsPath())) writeSettings(readSettings());
  ipcMain.handle('mcp:status', async () => status());
  ipcMain.handle('mcp:set-enabled', async (_event, { enabled } = {}) => setEnabled(enabled));
  ipcMain.handle('mcp:set-access', async (_event, { access } = {}) => setAccess(access));
  ipcMain.handle('mcp:rotate-token', async () => rotateToken());
  ipcMain.handle('mcp:approval-pending', async () => approvals.pending());
  ipcMain.handle('mcp:approval-response', async (_event, { id, approved } = {}) => approvals.respond(id, approved));
  return {
    /** Start it if the user left it on. Never throws: a port clash must not stop the app launching. */
    startIfEnabled: async () => {
      if (!readSettings().enabled) return;
      try { await start(); } catch (err) { console.warn('[mcp] could not start:', err.message); }
    },
    stop,
  };
}

module.exports = {
  registerMcp,
  ACCESS_LEVELS,
  _test: { allTools, toolsNow, readSettings, setAccess, workflowTool, setDeps: (d) => { deps = d; } },
};
