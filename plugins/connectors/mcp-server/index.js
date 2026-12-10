/**
 * MCP server — use the tools of any Model Context Protocol server: a remote
 * one by URL (Streamable HTTP) or a local one started by a command (stdio).
 *
 * It is an API connection like REST API: a Data Source node reads it and an
 * Output node or Join writes to it through AI-written code the user approves.
 * The difference is what that code calls. Instead of HTTP requests it calls
 * the server's tools, through the `mcp` helper the runner hands it, and it
 * needs no endpoint notes: the server describes its own tools.
 *
 * The protocol client, the connection test and the tool list the AI is shown
 * are attached by lib/apiConnectors (completeApiConnector, `mcp: true`), so
 * this file is data only.
 */

module.exports = {
  type: 'connector',
  id: 'mcp-server',
  name: 'MCP server',
  dbCategory: 'API',
  authType: 'custom',
  mcp: true,

  apiReference: {
    title: 'MCP server',
    userDescribed: true,
    docsUrl: 'the server\'s own tool descriptions',
    headers: {},
    endpoints: [],
    writes: { endpoints: [{ method: 'TOOL', path: '(a tool that creates or changes records)', label: 'Any of the server\'s tools that writes', batch: 1, upsert: null }], notes: [] },
  },

  configSchema: {
    fields: [
      { name: 'mcpTransport', type: 'select', label: 'How to connect', required: true, sensitive: false, default: 'http',
        options: [
          { value: 'http', label: 'Remote server (URL)' },
          { value: 'stdio', label: 'Local command' },
        ],
        helpText: 'A remote server has a URL, usually ending in /mcp. A local one is started by a command such as npx or uvx.' },
      { name: 'mcpUrl', type: 'string', label: 'Server URL', placeholder: 'https://example.com/mcp', required: false, sensitive: false,
        visibleWhen: { mcpTransport: 'http' },
        helpText: 'The server\'s MCP endpoint.' },
      { name: 'mcpHeaders', type: 'keyValue', label: 'Headers', required: false, sensitive: true, maxPairs: 20,
        keyPlaceholder: 'Header (e.g. Authorization)', valuePlaceholder: 'Value (e.g. Bearer …)', publicKeysField: 'mcpHeaderKeys',
        visibleWhen: { mcpTransport: 'http' },
        helpText: 'Sent with every request, usually for an API key or token. Values are encrypted on this computer.' },
      { name: 'mcpHeaderKeys', type: 'internal', sensitive: false },
      { name: 'mcpCommand', type: 'string', label: 'Command', placeholder: 'npx', required: false, sensitive: false,
        visibleWhen: { mcpTransport: 'stdio' },
        helpText: 'The program that starts the server: npx, uvx, docker, or a full path. Ternlux runs it on this computer, so only add servers you trust.' },
      { name: 'mcpArgs', type: 'string', label: 'Arguments', placeholder: '-y @modelcontextprotocol/server-filesystem /Users/me/data', required: false, sensitive: false,
        visibleWhen: { mcpTransport: 'stdio' },
        helpText: 'Separated by spaces; quote an argument that contains spaces. Put keys in Environment, not here: arguments are not encrypted.' },
      { name: 'mcpEnv', type: 'keyValue', label: 'Environment', required: false, sensitive: true, maxPairs: 30,
        keyPlaceholder: 'Variable (e.g. GITHUB_TOKEN)', valuePlaceholder: 'Value', publicKeysField: 'mcpEnvKeys',
        visibleWhen: { mcpTransport: 'stdio' },
        helpText: 'Environment variables the server reads, such as API keys. Values are encrypted on this computer.' },
      { name: 'mcpEnvKeys', type: 'internal', sensitive: false },
      { name: 'mcpHiddenTools', type: 'string', label: 'Tools to turn off', placeholder: 'delete_file, send_email', required: false, sensitive: false,
        helpText: 'Optional. Tool names, separated by commas, that Ternlux should never use. Test connection lists every tool.' },
    ],
  },

  metadata: {
    displayName: 'MCP server',
    description: 'Use the tools of any MCP server, remote by URL or local by command, in the chat and in workflows.',
    version: '1.0.0',
    author: 'Ternlux',
  },
};
