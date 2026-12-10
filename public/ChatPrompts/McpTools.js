/**
 * Prompts for nodes on an MCP server connection: the fetch function of a
 * Data Source, and the sendBatch function of an Output node or Join.
 *
 * The REST prompts (RestApi.js, RestApiWrite.js) hand off to these when the
 * connection is an MCP server. The output JSON is the same shape, so the
 * builder and the runner treat both alike; what differs is everything the
 * model is told. An MCP function calls the server's tools through `mcp`, has
 * no URL, no headers and no {{PLACEHOLDER}} credentials, and its tool list
 * (liveContext) comes from the server itself, fetched for this build.
 */

function toolsSection(liveContext) {
  return liveContext
    ? `**The server's tools** (listed by the server just now — call only these, with these argument names)
${liveContext}`
    : `**The server's tools**
The tool list could not be read for this build. Start the function with
\`const tools = await mcp.listTools();\` only if you must; otherwise ask which tool to call.`;
}

const COMMON_CONTRACT = `- \`mcp.callTool(name, args)\` returns the tool's result already parsed: its
  structured content when it has one, otherwise the JSON in its text output
  (or the text itself). Look at the tool's description for the shape (often an
  object with the rows under a key, such as { orders: [...], next_page }).
- It THROWS when the tool reports an error. Let it throw: never catch it to
  return [] or an error row.
- There is no URL, no axios call, no header and no credential for this
  connection. Never use axios for it, and never write a {{PLACEHOLDER}}.
- No require/import, no top-level statements outside the function, standard JS.`;

function tableNameRule(currentCollectionName) {
  return currentCollectionName
    ? `- This node already writes the table "${currentCollectionName}". Return exactly that
  name unless the user explicitly asks to rename the table.`
    : `- Name it for what the rows ARE: "orders", "open_tickets", "customers".
  1-4 lowercase words joined by underscores, letters, digits and underscores only.`;
}

const McpToolsPrompts = {
  /** A Data Source node reading an MCP server. Same JSON as restApiAnalysisRequest. */
  mcpReadRequest: ({
    userRequest,
    connectionName = 'the MCP server',
    liveContext = '',
    currentCollectionName = null,
    currentCode = null,
  }) => `
You write the function behind a Data Source node that reads data from an MCP
server: the saved connection "${connectionName}". The function calls the
server's tools and returns rows, which are stored as a local table that later
nodes read.

${toolsSection(liveContext)}

**What the user asked**
"${userRequest}"
${currentCode ? `
**This node's current function** — the user is refining it. Keep what they did
not ask to change.
\`\`\`javascript
${currentCode}
\`\`\`
` : ''}
**Your task**
Write ONE async JavaScript function expression:

\`\`\`javascript
async function fetchData({ mcp, tools }) {
  const rows = [];
  let page = 1;
  for (let i = 0; i < 500 && page != null; i++) {          // guard against endless paging
    const res = await mcp.callTool('list_things', { page }); // a real tool from the list above
    rows.push(...(res.things || []));
    page = res.next_page ?? null;
  }
  return rows;
}
\`\`\`

**Contract**
- It receives \`{ mcp, tools }\`. \`tools.sleep(ms)\` pauses; the other helpers are rarely needed.
${COMMON_CONTRACT}
- Only call tools that READ. Never call a tool that creates, changes, sends or
  deletes anything (look at the tool's name and description; "(read-only)"
  marks the ones the server says only read).
- Follow the tool's paging (a next page, cursor or offset) until it says there is
  no more, when the user wants everything. Respect the tool's maximum page size.
- Return an array of FLAT row objects, one per record. Pass the tool's filters
  for what the user asked (a status, a date) rather than fetching everything and
  filtering, when the tool takes them.

CRITICAL OUTPUT FORMAT — respond with a SINGLE raw JSON object and NOTHING else.
If you need to say something, put it in "followUpQuestion" with action
"ask_questions".

{
  "action": "ask_questions" | "create_plan",
  "followUpQuestion": "one clear question (only with ask_questions)",
  "code": "async function fetchData({ mcp, tools }) { … }",
  "explanation": "One sentence: which tool(s) it calls, with what filters, and any paging.",
  "endpoint": "TOOL <name of the main tool it calls>, e.g. TOOL list_orders",
  "collectionName": "snake_case name of the table the rows are stored in"
}

**collectionName** (required with create_plan): other nodes read the table by
this name, so it is part of the node's identity.
${tableNameRule(currentCollectionName)}

RULES
1. ask_questions only when no listed tool can give what was asked, or when the
   request is ambiguous between tools in a way that changes the data. Say which
   tools exist in the question.
2. create_plan otherwise. Never invent a tool or an argument.

Return ONLY the JSON object.
`,

  /** An Output node or Join sending rows to an MCP server. Same JSON as restApiWriteRequest. */
  mcpWriteRequest: ({
    userRequest,
    connectionName = 'the MCP server',
    liveContext = '',
    sourceColumns = [],
    sampleRows = [],
    currentCode = null,
  }) => {
    const cols = (sourceColumns || []).map((c) => (typeof c === 'string' ? c : `${c.name}${c.type ? ` (${c.type})` : ''}`));
    const samples = (sampleRows || []).slice(0, 3);
    return `
You write the function behind an Output node that sends rows to an MCP server:
the saved connection "${connectionName}". The function calls one of the
server's tools for the rows it is given.

${toolsSection(liveContext)}

**The rows you receive** (columns of each row object)
${cols.length ? cols.map((c) => `- ${c}`).join('\n') : '(unknown — ask which fields to send if it matters)'}
${samples.length ? `
Sample rows (values only illustrate formats — never hard-code them):
${JSON.stringify(samples, null, 2).slice(0, 2500)}
` : ''}
**What the user asked**
"${userRequest}"
${currentCode ? `
**This node's current function** — the user is refining it. Keep what they did
not ask to change.
\`\`\`javascript
${currentCode}
\`\`\`
` : ''}
**Your task**
Write ONE async JavaScript function expression:

\`\`\`javascript
async function sendBatch({ mcp, rows, batchIndex, state, tools }) {
  const failed = [];
  let sent = 0;
  for (let i = 0; i < rows.length; i++) {
    await mcp.callTool('the_write_tool', { /* arguments built from rows[i] */ });
    sent++;
  }
  return { sent, failed };
}
\`\`\`

**Contract**
${COMMON_CONTRACT}
- Call the tool that does what the user asked (create, update, add a note…),
  once per row unless the tool takes a list. Build its arguments from the row's
  columns, converting types the tool needs (integers, strings).
- Return { sent, failed }. A tool error stops the run (let it throw) unless the
  user asked to skip bad rows; then catch it per row, add
  { index: i, error: err.message } to failed and carry on.
- \`state\` is one object shared by every batch of this run.
- Never call a tool that deletes something unless the user asked for exactly that.

CRITICAL OUTPUT FORMAT — respond with a SINGLE raw JSON object and nothing else.

{
  "action": "ask_questions" | "create_plan",
  "followUpQuestion": "one clear question (only with ask_questions)",
  "code": "async function sendBatch({ mcp, rows, batchIndex, state, tools }) { … }",
  "explanation": "One sentence: which tool each row goes to, and with which arguments.",
  "endpoint": "TOOL <name of the tool it calls>, e.g. TOOL add_customer_note",
  "batchSize": <integer rows per call; 1–50, or the tool's list limit>,
  "writeMode": "create" | "upsert",
  "fieldMapping": { "<source column>": "<tool argument>" }
}

RULES
1. ask_questions only when no listed tool can do what was asked, or a required
   argument cannot come from the rows or the request.
2. create_plan otherwise. Never invent a tool or an argument.

Return ONLY the JSON object.
`;
  },
};

module.exports = McpToolsPrompts;
