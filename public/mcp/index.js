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
 *
 * Nothing here writes. run_query goes through the chat's read-only guard
 * (`readOnlyQuery`), so a statement that changes data is refused whatever the
 * access level.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createMcpServer } = require('./server');
const fileTools = require('../chat/fileTools');

const SETTINGS_FILE = 'ternlux-mcp.json';
const DEFAULT_PORT = 4319;
const ACCESS_LEVELS = ['schema', 'data'];
const DEFAULT_ACCESS = 'schema';

let running = null; // { server, port }
let deps = null; // { buildHelpers, readOnlyQuery, getUserDataDir, version }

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

/** Every tool, tagged with the lowest access level that includes it. */
function allTools() {
  const helpers = () => deps.buildHelpers();
  const connectionArg = { type: 'string', description: 'Connection name or id, from list_connections.' };

  return [
    {
      level: 'schema',
      name: 'list_connections',
      description: 'The connections saved in Ternlux: name, id and type. No credentials. A folder connection is a '
        + 'directory whose CSV, Excel, JSON, Parquet and Avro files (at any depth) are its tables.',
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
      description: 'List the tables (or collections) of a connection.',
      inputSchema: { type: 'object', properties: { connection: connectionArg }, required: ['connection'], additionalProperties: false },
      run: async (args) => (await helpers()).getTables(args.connection),
    },
    {
      level: 'schema',
      name: 'get_columns',
      description: 'List the columns of a table, with their types.',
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
      description: 'Find files in the user\'s folder and file connections, including nested subfolders, by path, '
        + 'format, modified date or column name. Returns connection, table (the name run_query uses), file, sheet, '
        + 'size and modified date, newest first. Reads no rows.',
      inputSchema: {
        type: 'object',
        properties: {
          ...FILE_FILTERS,
          column: { type: 'string', description: 'Keep files with a column whose name contains this.' },
          limit: { type: 'number' },
        },
        additionalProperties: false,
      },
      run: async (args) => fileTools.findFiles((await helpers()).connections, args),
    },
    {
      level: 'data',
      name: 'search_files',
      description: 'Search inside the user\'s local files (CSV, Excel, JSON, Parquet, Avro) for rows containing a '
        + 'value, case-insensitive. Each match names connection › file › sheet › row and includes the row. Bounded; '
        + 'says when it stopped early.',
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
      run: async (args) => fileTools.searchFiles((await helpers()).connections, args),
    },
    {
      level: 'data',
      name: 'run_query',
      description: 'Run read-only SQL on a connection, in that connection\'s own dialect (include a LIMIT). '
        + 'Statements that change data are refused. For a folder connection, name the table find_files returned.',
      inputSchema: {
        type: 'object',
        properties: {
          connection: connectionArg,
          query: { type: 'string', description: 'Read-only SQL.' },
          limit: { type: 'number' },
        },
        required: ['connection', 'query'],
        additionalProperties: false,
      },
      run: async (args) => {
        if (readSettings().access !== 'data') {
          throw new Error('Reading data is not allowed at this access level. The user can allow it in Ternlux → Settings → MCP server.');
        }
        return deps.readOnlyQuery(await helpers(), args);
      },
    },
  ];
}

/** The tools the current access level allows. */
function toolsNow() {
  const rank = ACCESS_LEVELS.indexOf(readSettings().access);
  return allTools().filter((tool) => ACCESS_LEVELS.indexOf(tool.level) <= rank);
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
  return status();
}

/** Replace the token; every client has to be given the new one. */
function rotateToken() {
  writeSettings({ ...readSettings(), token: newToken() });
  return status();
}

/**
 * Wire the MCP server into the app. Call once at startup.
 *
 * @param {object}   options
 * @param {object}   options.ipcMain
 * @param {function} options.buildHelpers    () => the main-process helper bundle
 * @param {function} options.readOnlyQuery   (helpers, { connection, query, limit }) => rows; must refuse writes
 * @param {function} options.getUserDataDir
 * @param {string}   options.version
 */
function registerMcp({ ipcMain, buildHelpers, readOnlyQuery, getUserDataDir, version }) {
  deps = { buildHelpers, readOnlyQuery, getUserDataDir, version };
  // Settle the token once, so the one shown to the user is the one that is checked.
  if (!fs.existsSync(settingsPath())) writeSettings(readSettings());
  ipcMain.handle('mcp:status', async () => status());
  ipcMain.handle('mcp:set-enabled', async (_event, { enabled } = {}) => setEnabled(enabled));
  ipcMain.handle('mcp:set-access', async (_event, { access } = {}) => setAccess(access));
  ipcMain.handle('mcp:rotate-token', async () => rotateToken());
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
  _test: { allTools, toolsNow, readSettings, setDeps: (d) => { deps = d; } },
};
