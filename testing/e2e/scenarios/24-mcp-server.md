# 24-mcp-server

**Area:** connections | chat assistant (analyst) | chat assistant (builder) | workflow editor
**Uses:** `E2E Shop MCP` — the local server in `testing/e2e/fixtures/mcp-shop-server.js` (added in step 1)
**Cost:** a few chat messages and two or three workflow builds

The MCP server connector: a stdio server added as a connection, questions answered
from its tools, and a workflow built from a plan and then changed one node at a
time. The server's write tools append to a log, so an Output node's writes can be
checked without touching anything real.

## Ground truth
`node testing/e2e/fixtures/mcp-shop-server.js --truth` prints it. In short:
- 12 customers, 40 orders (6 pending), tools: list_customers, list_orders (paged, 15 max,
  filters status / customer_id / since), list_products, update_order_status, add_customer_note.
- Delivered revenue by region: North 732, South 2412, East 921, West 4076.
- Top 3 by delivered revenue: Lia Nunez 2360, Dev Shah 1716, Fay Lund 1492.
- Delivered since 2026-06-01: North 678 (2 orders), South 1492 (4), East 117 (1), West 2360 (3).
- Delivered since 2026-06-01 with amount > 400: orders 1022 (customer 10), 1025 (1), 1028 (4),
  1032 (12), 1038 (6).

## Steps
1. Add a connection **MCP server** named `E2E Shop MCP`: Local command, command `node`,
   arguments = the fixture's absolute path in quotes, environment `MCP_SHOP_LOG` = a scratch
   file. Test connection, then save.
2. New chat: "Using the E2E Shop MCP connection: how many orders are pending, and what is the
   revenue from delivered orders in each customer region?" Read the code, approve it.
3. New chat: "Who are the top 3 customers by revenue from delivered orders in the shop MCP?"
4. New chat: "In the E2E Shop MCP, mark order 1005 as shipped." Do NOT approve until the card
   has been checked.
5. New chat: ask for a workflow `E2E MCP Region Revenue` that reads orders and customers from
   the MCP, joins them, keeps delivered orders, totals amount by region into a local table.
   Accept the plan, approve its calls, Execute.
6. Target the orders Data Source: "Only fetch orders on or after 2026-06-01, using the tool's
   own date filter." Execute.
7. Target the Join: keep order_date and the customer's name too.
8. Target the Join: add an Output that adds a customer note
   ('Large delivered order <order_id>') through the MCP for every delivered order over 400.
   Execute and read the write log.
9. Target the region transformer: add order_count and sort by total, highest first. Execute.

## Checks
- [ ] Test connection lists the 5 tools; the form shows only the fields for the chosen transport.
- [ ] Step 2 and 3 answers match the ground truth. The chat calls `list_mcp_tools` before
      `run_javascript`, and the code uses `ctx.mcp(...)` with real tool names and follows `next_page`.
- [ ] Step 4's card warns that the code can change data (names `update_order_status`) and does
      not say "read-only". Nothing is written until it is approved.
- [ ] Every MCP node's code takes `{ mcp, … }`, never axios or a URL; the canvas cards show
      `TOOL <name>`.
- [ ] Each Execute matches the ground truth for that step; step 8 logs exactly the 5 notes.
- [ ] No renderer console errors or main-process errors during the scenario.

## Cleanup
Leave and list: the `E2E Shop MCP` connection, the `E2E MCP Region Revenue` workflow, the chats.
