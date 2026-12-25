Live URL: https://learn-mcp-step-09.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-09` is deployed to Cloudflare Workers with its own D1 auth database (`learn-mcp-step-09-auth`), KV namespace (`learn-mcp-step-09-settings`), `AI` binding, Hyperdrive (`HYPERDRIVE`), three self-contained React MCP Apps widgets (`OrdersTable`, `SalesChart`, `OrderForm`) registered as `ui://` resources (`text/html;profile=mcp-app`) and linked via `_meta.ui.resourceUri`, `npm run build:widgets`, `npm run typecheck`, `npm test`, and `wrangler deploy --dry-run` passing, and screenshots saved (`claude.png`, `chatgpt.png`).

# Step 09: Generative UI with MCP Apps — Notes

## What was built

- Copied Step 08 into `step-09-generative-ui-mcp-apps/` as Worker `learn-mcp-step-09` (`compatibility_date = "2026-12-24"`).
- Provisioned dedicated Step 09 resources:
  - D1 auth database `learn-mcp-step-09-auth` (`f5d58c94-ee76-4527-b44c-8a00c4157b2c`).
  - KV namespace `learn-mcp-step-09-settings` (`4106d12444db46de9b4ef8826a1fbd48`, preview `d0134a27e0cd4b028ce3941dc11bc187`).
  - Hyperdrive `learn-mcp-step-09-db` (`e6a660b902d44ec38c8ffd9cf2df0934`, caching disabled).
- Built a self-contained React + Vite single-file widget pipeline ([scripts/build-widgets.mjs](scripts/build-widgets.mjs)):
  - Compiles each widget into one inline HTML file (zero CDN scripts, zero external chart libraries) and writes [widgets-generated.ts](widgets-generated.ts) for Worker serving.
  - `deploy` runs `npm run build:widgets && wrangler deploy`.
- Built three portable, accessible, theme-aware React MCP Apps widgets using only standard `@modelcontextprotocol/ext-apps` APIs (zero `window.openai` or Claude-specific calls):
  - **`OrdersTable`** (`ui://stockroom/orders-table.html`) linked to `list_orders`: shows orders with explicit status text labels, page totals, and `Previous` / `Next page` / `Refresh` buttons calling `list_orders` through `app.callServerTool`.
  - **`SalesChart`** (`ui://stockroom/sales-chart.html`) linked to `get_sales_summary`: interactive bar chart with `month` / `product` / `customer` tabs calling `get_sales_summary` via `app.callServerTool`.
  - **`OrderForm`** (`ui://stockroom/order-form.html`) linked to `create_order`: form with `customerId`, `orderDate`, dynamic line items, client validation, and submit calling `create_order` via `app.callServerTool` with accessible success/error alerts.
- Preserved concise text summaries and `structuredContent` on every tool so clients that do not render MCP Apps still receive a complete answer.

## How to build, migrate, test, and deploy

```powershell
cd step-09-generative-ui-mcp-apps
npm install
npm run build:widgets
npx wrangler d1 migrations apply learn-mcp-step-09-auth --local
npx wrangler d1 migrations apply learn-mcp-step-09-auth --remote
npm run migrate:all
npm run typecheck
npm test
npx wrangler hyperdrive create learn-mcp-step-09-db --connection-string="<APP_DATABASE_URL>" --caching-disabled=true --binding=HYPERDRIVE --update-config
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Client verification & screenshots

- **Live endpoint:** `https://learn-mcp-step-09.learningmcp.workers.dev/mcp`
- **Claude:**
  - `claude_mcp_9.png` — Step 09 MCP server connected in Claude.
  - `claude_chat_9.png` — `OrdersTable` interactive widget test in Claude.
  - `claude_chat_9.1.png` — `SalesChart` interactive widget test in Claude.
  - `claude_chat_9.2.png` — `OrderForm` test in Claude.
- **ChatGPT:**
  - `chatgpt_mcp_9.png` — Step 09 MCP server connected in ChatGPT.
  - `chatgpt_chat_9.png` — `OrdersTable` interactive widget test in ChatGPT.
  - `chatgpt_chat_9.1.png` — `SalesChart` interactive widget test in ChatGPT.
  - `chatgpt_chat_9.2.png` — `OrderForm` test in ChatGPT.

## Practice questions

Practice: 1 A, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 C, 9 B, 10 C, 11 D, 12 A, 13 D, 14 C, 15 A

## Reflection

- Learned: I learned how MCP Apps show interactive React widgets like OrdersTable, SalesChart and OrderForm directly inside Claude and ChatGPT instead of long text replies. The widget lives in a ui resource and runs in a sandbox, and the tool links to it so the client knows which screen to open.

- Hard: I got stuck on two things. First, understanding how the tool connects to the ui resource — just writing the React widget is not enough. Second, during testing, asking "open the order form" did not open it because create_order needed a customerId and a product first, so I had to fetch those IDs from list_orders before opening it.

- Next: I want to practise using these widgets with real skills so the model knows when and how to use each screen properly.
