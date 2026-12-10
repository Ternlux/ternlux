# MCP server connector

Use the tools of any Model Context Protocol server in Ternlux: in the chat,
on a Data Source node and as an Output or Join destination.

This is the other direction from [Ternlux's own MCP server](../../mcp/README.md),
which lets outside AI apps use Ternlux. Here Ternlux is the client.

## Adding one

**Connections → New connection → MCP server.** Pick how to connect:

| Field | When | Notes |
| --- | --- | --- |
| How to connect | Always | **Remote server (URL)** or **Local command** |
| Server URL | Remote | The server's MCP endpoint, often ending in `/mcp` |
| Headers | Remote | Sent with every request, usually `Authorization: Bearer …`. Values are encrypted on this computer |
| Command | Local | The program that starts the server: `npx`, `uvx`, `docker` or a full path |
| Arguments | Local | Separated by spaces; quote one that contains spaces. Not encrypted, so keep keys out of them |
| Environment | Local | Variables the server reads, such as `GITHUB_TOKEN`. Values are encrypted on this computer |
| Tools to turn off | Optional | Tool names, separated by commas, that Ternlux must never use |

For example, a local filesystem server:

- Command: `npx`
- Arguments: `-y @modelcontextprotocol/server-filesystem /Users/me/data`

**Test connection** starts or reaches the server and lists every tool it
offers. Use that list to pick tools to turn off.

A local command runs on your computer with your permissions. Only add
servers you trust.

## Using it

There are no endpoints to describe: an MCP server describes its own tools,
and the assistant reads that list each time it builds something.

- **In the chat**, ask for what you want ("list my open GitHub issues with
  the GitHub MCP"). The assistant looks at the server's tools with
  `list_mcp_tools`, then writes a short function that calls them. You read
  the function and approve it before anything runs.
- **On a Data Source node**, pick the MCP connection and describe the data.
  The node's code calls the tools and turns the result into rows, the same
  way a REST API node does. You approve the code before its first run.
- **On an Output node or a Join**, the code calls a tool that creates or
  changes records, once per row or per batch.

Inside that code, the connection is reached through a helper rather than a
URL:

```js
async function fetchData({ mcp }) {
  const orders = await mcp.callTool('list_orders', { status: 'open' });
  return orders;
}
```

`callTool` returns the tool's result already parsed (its structured content,
or the JSON in its text output) and throws when the tool reports an error.
In the chat's functions the same helper is `ctx.mcp('connection name')`.

## Good to know

- A local server is started when it is first needed and stopped after a few
  idle minutes, or when Ternlux quits.
- Apps started from the Dock don't get your Terminal's `PATH`. Ternlux adds
  the usual install folders (Homebrew, `/usr/local/bin`, `~/.local/bin`…);
  if a command is still not found, enter its full path.
- Supported: tools over Streamable HTTP and stdio. Not yet supported: servers
  that sign in with MCP's own OAuth flow (use a header with a token instead),
  and servers that ask the client for sampling or other client features.
