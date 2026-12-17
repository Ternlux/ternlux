# MCP server

Ternlux can act as an **MCP server**, so AI tools on the same computer —
Claude Desktop, Claude Code, Cursor and other Model Context Protocol
clients — can use your saved connections and local files.

It is **off by default**. Turn it on in **Settings → MCP server**.

To go the other way and use another MCP server's tools inside Ternlux, add it
as a connection: see [MCP server connector](../plugins/connectors/mcp-server.md).

## What a client can do

You choose one access level. Connected apps that support it get the new tool
list straight away; others see it the next time they connect.

| Level | Tools | What it can see |
| --- | --- | --- |
| **Schemas only** (default) | `list_connections`, `get_tables`, `get_columns`, `find_files`, `get_connection`, `list_workflows`, `get_workflow`, `get_workflow_nodes`, `list_executions`, `list_dashboards`, `list_docs`, `read_doc` | Connections, tables, columns, file names, your workflows and their run history, your dashboards' names, and these docs. No rows: workflow sample rows are left out. |
| **Read data** | the above, plus `run_query`, `search_files`, `get_execution`, `get_dashboard` | Rows: read-only queries on any connection, searching inside local files, full run logs, and each dashboard's numbers, findings and analysis code. |
| **Read data, execute code and run workflows** | the above, plus `run_javascript` and `run_workflow` | The app's own JavaScript, and runs of your saved workflows, each only after you approve it — see below. |

Queries are read-only at every level. The check is rules, not AI, so it works
without an AI key: SQL is parsed in the connection's own dialect and scanned
for anything that writes; MongoDB, vector and API queries are checked by
operation and HTTP method. Credentials and your AI provider key are never
exposed.

### Read data, execute code and run workflows

At this level the app also gets `run_javascript`: it writes one function, and Ternlux shows
you the code and the app's explanation in a "wants to run code" window. It runs
only if you click **Run**. Don't run, closing the window, or five minutes with
no answer all refuse it. The code's database queries are read-only, and
credential values are removed from what it returns, but the code itself runs
inside Ternlux and can use the API keys saved on your connections and make
web requests. Read it before you run it.

The app also gets `run_workflow`: it names one of your saved workflows (by
its exact name or id, from `list_workflows`) and a reason. Ternlux shows a
"approve this workflow run" card with the workflow's name, the reason, its
steps, and which Output steps write data. The workflow runs only if you click
**Run workflow**, with the same rules as code: Don't run, closing the window,
or five minutes with no answer all refuse it. It runs exactly as saved, the
same as pressing Execute, so its Output steps write wherever you set them up.
The app can't create or edit workflows. The run appears in the Executions tab
with the trigger **MCP client** and the app's reason. The tool waits for the
run to finish (two minutes by default, ten at most) and returns its status,
row counts and execution id; a longer run keeps going in Ternlux. If that
workflow is already running, the request is refused.

`find_files` and `search_files` are the same tools the in-app assistant
uses: they cover folder connections (including nested subfolders and files
saved later) and single-file connections. See
[Folder connections](../connections/README.md#folder-connections).
Over MCP they cover data files only: the in-app assistant's code-file
reading (`read_file`, and listing or searching scripts) is not offered.

## Connecting an AI app

Turn the server on in **Settings → MCP server**. The page then shows a tab for
each app with ready-to-copy snippets that already contain your address
(`http://127.0.0.1:4319/mcp` by default) and token. Ternlux has to stay open,
with the switch on, while the app uses it.

**Claude Code** — one command in a terminal:

```
claude mcp add --transport http --scope user ternlux http://127.0.0.1:4319/mcp --header "Authorization: Bearer <token>"
```

Check it with `claude mcp list` (ternlux shows `✔ Connected`); in a session,
`/mcp` lists its tools.

**Codex** (OpenAI's coding agent — the way to use Ternlux from ChatGPT's
side): put the token in your shell profile, e.g. `export
TERNLUX_MCP_TOKEN="<token>"` in `~/.zshrc`, then add to `~/.codex/config.toml`:

```
[mcp_servers.ternlux]
url = "http://127.0.0.1:4319/mcp"
bearer_token_env_var = "TERNLUX_MCP_TOKEN"
```

and start a new Codex session.

**Cursor**: add to `~/.cursor/mcp.json` (or Cursor Settings → MCP):

```
{ "mcpServers": { "ternlux": { "url": "http://127.0.0.1:4319/mcp",
  "headers": { "Authorization": "Bearer <token>" } } } }
```

**Claude Desktop** can't send a token to a local server on its own, so it
connects through `mcp-remote` (needs Node.js). Settings → Developer → Edit
Config, then add to `claude_desktop_config.json`:

```
{ "mcpServers": { "ternlux": { "command": "npx",
  "args": ["-y", "mcp-remote", "http://127.0.0.1:4319/mcp", "--header", "Authorization:${TERNLUX_AUTH}"],
  "env": { "TERNLUX_AUTH": "Bearer <token>" } } } }
```

and restart Claude Desktop.

**ChatGPT (web and desktop) cannot connect.** ChatGPT reaches MCP servers from
OpenAI's cloud over the public internet, so it can't see a server on your
computer, and putting Ternlux on the internet would expose your data. Use
Codex instead.

**New token** replaces the token; apps using the old one stop working until
you update them.

## Security

- Listens on `127.0.0.1` only, never on the network.
- Every request needs the token; a wrong or missing token gets `401`.
- Requests from a web page on another site are refused (`403`), so a
  browser tab cannot reach it.
- The settings file holding the token is readable by your user account only.

The port is stored in `ternlux-mcp.json` in Ternlux's app data folder; if
4319 is taken, change `port` there and turn the server off and on.
