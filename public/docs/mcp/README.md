# MCP server

Ternlux can act as an **MCP server**, so AI tools on the same computer —
Claude Desktop, Claude Code, Cursor and other Model Context Protocol
clients — can use your saved connections and local files.

It is **off by default**. Turn it on in **Settings → MCP server**.

## What a client can do

You choose one access level, and a change applies to the next request:

| Level | Tools | What it can see |
| --- | --- | --- |
| **Schemas only** (default) | `list_connections`, `get_tables`, `get_columns`, `find_files` | Connection names and types, tables, columns, and file names, dates and column names in folder and file connections. No rows. |
| **Read data** | the above, plus `run_query`, `search_files` | Rows: read-only SQL on any connection, and searching inside local files. |

At every level the server only reads. A query that would change data is
refused, and credentials, API keys and your AI provider key are never
exposed.

`find_files` and `search_files` are the same tools the in-app assistant
uses: they cover folder connections (including nested subfolders and files
saved later) and single-file connections. See
[Folder connections](../connections/README.md#folder-connections).

## Connecting a client

With the server on, the settings page shows:

- **Address** — `http://127.0.0.1:4319/mcp` by default.
- **Token** — sent as `Authorization: Bearer <token>` on every request.
- **Client config** — a ready-to-paste JSON block for clients that take an
  `mcpServers` entry (`type: "http"`, the address, and the token header).

**New token** replaces the token; clients using the old one stop working.

## Security

- Listens on `127.0.0.1` only, never on the network.
- Every request needs the token; a wrong or missing token gets `401`.
- Requests from a web page on another site are refused (`403`), so a
  browser tab cannot reach it.
- The settings file holding the token is readable by your user account only.

The port is stored in `ternlux-mcp.json` in Ternlux's app data folder; if
4319 is taken, change `port` there and turn the server off and on.
