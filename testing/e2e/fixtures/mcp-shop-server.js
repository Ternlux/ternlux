#!/usr/bin/env node
/**
 * "Shop" MCP server for end-to-end tests of the MCP server connector.
 *
 * Small, fixed data (12 customers, 40 orders, 10 products) so every answer has
 * a ground truth; see `node mcp-shop-server.js --truth`. Two write tools record
 * what they were sent in a JSON-lines file, so an Output node's writes can be
 * checked:  MCP_SHOP_LOG=/path/writes.jsonl (default: ./mcp-shop-writes.jsonl).
 *
 *   stdio (default)   node mcp-shop-server.js
 *   HTTP              node mcp-shop-server.js --http 8931     → http://127.0.0.1:8931/mcp
 *                     (requires the header Authorization: Bearer shop-token)
 */

const fs = require('fs');
const path = require('path');

const LOG = process.env.MCP_SHOP_LOG || path.join(process.cwd(), 'mcp-shop-writes.jsonl');

// ── data ───────────────────────────────────────────────────────────────────

const REGIONS = ['North', 'South', 'East', 'West'];
const CUSTOMERS = Array.from({ length: 12 }, (_, i) => ({
  customer_id: i + 1,
  name: ['Ada Park', 'Ben Cole', 'Cara Diaz', 'Dev Shah', 'Eli Moss', 'Fay Lund', 'Gus Hart', 'Hana Ito', 'Ivo Ruiz', 'Jo Kemp', 'Kai Lowe', 'Lia Nunez'][i],
  region: REGIONS[i % 4],
  segment: i % 3 === 0 ? 'Enterprise' : 'SMB',
  signup_date: `2025-${String((i % 12) + 1).padStart(2, '0')}-15`,
}));

const PRODUCTS = [
  ['P01', 'Desk Lamp', 'Home', 39], ['P02', 'Office Chair', 'Furniture', 249], ['P03', 'Standing Desk', 'Furniture', 499],
  ['P04', 'Monitor 27"', 'Electronics', 329], ['P05', 'Keyboard', 'Electronics', 89], ['P06', 'Mouse', 'Electronics', 49],
  ['P07', 'Notebook Pack', 'Stationery', 15], ['P08', 'Pen Set', 'Stationery', 12], ['P09', 'Bookshelf', 'Furniture', 179],
  ['P10', 'Webcam', 'Electronics', 119],
].map(([product_id, name, category, price]) => ({ product_id, name, category, price }));

const STATUSES = ['delivered', 'delivered', 'shipped', 'delivered', 'pending', 'cancelled'];
const ORDERS = Array.from({ length: 40 }, (_, i) => {
  const p = PRODUCTS[(i * 3) % 10];
  const qty = (i % 4) + 1;
  return {
    order_id: 1001 + i,
    customer_id: (i * 5) % 12 + 1,
    product_id: p.product_id,
    quantity: qty,
    amount: p.price * qty,
    status: STATUSES[i % 6],
    order_date: `2026-${String(Math.floor(i / 4) + 1).padStart(2, '0')}-${String((i % 4) * 7 + 3).padStart(2, '0')}`,
  };
});

// ── tools ──────────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'list_customers',
    description: 'List customers. Optional filters: region (North|South|East|West), segment (Enterprise|SMB).',
    inputSchema: { type: 'object', properties: { region: { type: 'string', enum: REGIONS }, segment: { type: 'string', enum: ['Enterprise', 'SMB'] } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_orders',
    description: 'List orders, newest first, paged. Each order: order_id, customer_id, product_id, quantity, amount (USD), status, order_date. '
      + 'Filters: status (pending|shipped|delivered|cancelled), customer_id, since (YYYY-MM-DD, inclusive). '
      + 'Returns { orders, next_page } — pass next_page as page to get more; next_page is null on the last page. page_size max 15.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'shipped', 'delivered', 'cancelled'] },
        customer_id: { type: 'integer' },
        since: { type: 'string', description: 'YYYY-MM-DD' },
        page: { type: 'integer', default: 1 },
        page_size: { type: 'integer', default: 15, maximum: 15 },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_products',
    description: 'The product catalogue: product_id, name, category, price (USD). Optional filter: category.',
    inputSchema: { type: 'object', properties: { category: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'update_order_status',
    description: 'Change one order\'s status. Writes to the shop.',
    inputSchema: {
      type: 'object',
      properties: { order_id: { type: 'integer' }, status: { type: 'string', enum: ['pending', 'shipped', 'delivered', 'cancelled'] } },
      required: ['order_id', 'status'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'add_customer_note',
    description: 'Attach a note to a customer record. Writes to the shop.',
    inputSchema: {
      type: 'object',
      properties: { customer_id: { type: 'integer' }, note: { type: 'string' } },
      required: ['customer_id', 'note'],
    },
    annotations: { readOnlyHint: false },
  },
];

const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });

function logWrite(tool, args) {
  fs.appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), tool, args })}\n`);
}

function callTool(name, args = {}) {
  switch (name) {
    case 'list_customers':
      return text(CUSTOMERS.filter((c) => (!args.region || c.region === args.region) && (!args.segment || c.segment === args.segment)));
    case 'list_orders': {
      const size = Math.min(Math.max(Number(args.page_size) || 15, 1), 15);
      const page = Math.max(Number(args.page) || 1, 1);
      const rows = ORDERS
        .filter((o) => (!args.status || o.status === args.status)
          && (!args.customer_id || o.customer_id === Number(args.customer_id))
          && (!args.since || o.order_date >= args.since))
        .sort((a, b) => b.order_date.localeCompare(a.order_date) || b.order_id - a.order_id);
      const slice = rows.slice((page - 1) * size, page * size);
      // Structured content, as newer servers send it.
      const result = { orders: slice, next_page: page * size < rows.length ? page + 1 : null, total: rows.length };
      return { ...text(result), structuredContent: result };
    }
    case 'list_products':
      return text(PRODUCTS.filter((p) => !args.category || p.category.toLowerCase() === String(args.category).toLowerCase()));
    case 'update_order_status': {
      const o = ORDERS.find((x) => x.order_id === Number(args.order_id));
      if (!o) return fail(`No order ${args.order_id}`);
      logWrite(name, args);
      return text({ ok: true, order_id: o.order_id, status: args.status });
    }
    case 'add_customer_note': {
      if (!CUSTOMERS.find((c) => c.customer_id === Number(args.customer_id))) return fail(`No customer ${args.customer_id}`);
      if (!args.note) return fail('note is required');
      logWrite(name, args);
      return text({ ok: true });
    }
    default:
      return null;
  }
}

function handle(msg) {
  if (!msg || msg.id === undefined) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'shop', version: '1.0.0' },
        instructions: 'Amounts are in USD. Order dates are YYYY-MM-DD.',
      });
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      const r = callTool(msg.params.name, msg.params.arguments || {});
      return r ? ok(r) : { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${msg.params.name}` } };
    }
    case 'ping': return ok({});
    default: return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

// ── ground truth for the tests ─────────────────────────────────────────────

function truth() {
  const sum = (a) => a.reduce((n, x) => n + x, 0);
  const byStatus = {};
  for (const o of ORDERS) byStatus[o.status] = (byStatus[o.status] || 0) + 1;
  const delivered = ORDERS.filter((o) => o.status === 'delivered');
  const regionRevenue = {};
  for (const o of delivered) {
    const r = CUSTOMERS.find((c) => c.customer_id === o.customer_id).region;
    regionRevenue[r] = (regionRevenue[r] || 0) + o.amount;
  }
  const custRevenue = {};
  for (const o of delivered) custRevenue[o.customer_id] = (custRevenue[o.customer_id] || 0) + o.amount;
  const top = Object.entries(custRevenue).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([id, v]) => `${CUSTOMERS[id - 1].name} (${id}): ${v}`);
  const catRevenue = {};
  for (const o of delivered) {
    const c = PRODUCTS.find((p) => p.product_id === o.product_id).category;
    catRevenue[c] = (catRevenue[c] || 0) + o.amount;
  }
  return {
    customers: CUSTOMERS.length,
    orders: ORDERS.length,
    ordersByStatus: byStatus,
    totalRevenueAllOrders: sum(ORDERS.map((o) => o.amount)),
    deliveredRevenue: sum(delivered.map((o) => o.amount)),
    deliveredRevenueByRegion: regionRevenue,
    deliveredRevenueByCategory: catRevenue,
    top3CustomersByDeliveredRevenue: top,
    pendingOrderIds: ORDERS.filter((o) => o.status === 'pending').map((o) => o.order_id),
    ordersSince20260601: ORDERS.filter((o) => o.order_date >= '2026-06-01').length,
  };
}

// ── transports ─────────────────────────────────────────────────────────────

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--truth')) {
    console.log(JSON.stringify(truth(), null, 2));
  } else if (argv.includes('--http')) {
    const port = Number(argv[argv.indexOf('--http') + 1]) || 8931;
    require('http').createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer shop-token') { res.writeHead(401); res.end('{"error":"unauthorized"}'); return; }
      if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 200 : 405); res.end(); return; }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const reply = handle(JSON.parse(raw || '{}'));
        if (!reply) { res.writeHead(202); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'shop-session' });
        res.end(JSON.stringify(reply));
      });
    }).listen(port, '127.0.0.1', () => process.stderr.write(`shop MCP on http://127.0.0.1:${port}/mcp\n`));
  } else {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch (_) { continue; }
        const reply = handle(msg);
        if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    });
    process.stdin.on('end', () => process.exit(0));
  }
}

module.exports = { handle, truth, CUSTOMERS, ORDERS, PRODUCTS };
