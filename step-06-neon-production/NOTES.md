Live URL: https://learn-mcp-step-06.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-06` is deployed to Cloudflare Workers at `https://learn-mcp-step-06.learningmcp.workers.dev/mcp` with its own D1 auth database (`learn-mcp-step-06-auth`), Hyperdrive (`HYPERDRIVE`, id `10eca2600a89414b9f7996813d9d1cbb`, query caching OFF) pointing to the `step-06` Neon production branch under the least-privilege `stockroom_app` role (`rolbypassrls = false`), `FORCE ROW LEVEL SECURITY` on all business tables, `list_orders`, `get_order`, `get_sales_summary`, and transactional `create_order` verified, `npm test` (14/14 including the RLS data matrix and query check) passing, and screenshots saved (`claude_mcp_6.png`, `claude_chat_6.png`, `chatgpt_mcp_6.png`, `chatgpt_chat_6.png`).

# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security — Notes

## What was built

- Copied Step 05 into `step-06-neon-production/` as Worker `learn-mcp-step-06` (`compatibility_date = "2026-12-17"`).
- Provisioned dedicated Step 06 auth DB `learn-mcp-step-06-auth` (`3216292a-9c5b-4f13-ac63-17064f6641f2`).
- Added migration [008_rls_and_app_role.sql](db/migrations/008_rls_and_app_role.sql) creating the least-privilege connector role `stockroom_app` in SQL (`NOBYPASSRLS`, no DDL, no `TRUNCATE`), and enabling `ENABLE` + `FORCE ROW LEVEL SECURITY` across `staging.flat_sales`, `customers`, `categories`, `products`, `orders`, and `order_items` with policies bound to `TO PUBLIC`:
  - `USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))`
  - `WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))`
- Built [db.ts](db.ts) exporting one `forTenant(ctx, fn)` helper that connects through `env.HYPERDRIVE.connectionString`, opens one transaction (`BEGIN` ... `COMMIT`/`ROLLBACK`), and calls `SELECT set_config('app.tenant_id', $1, true)` strictly from the verified JWT token's `org_id`.
- Added production data tools in [index.ts](index.ts):
  - `list_orders`: filters (`dateFrom`, `dateTo`, `customerName`, `productName`, `status`) + keyset cursor pagination (`limit` 1–50) + page summary.
  - `get_order`: returns order header & lines, using identical `"Order not found."` whether nonexistent or in another company.
  - `get_sales_summary`: compact grouped totals (`month`, `product`, or `customer`).
  - `create_order`: validates customer & products in caller's company, inserts `orders` + `order_items` in a single atomic transaction, and copies `products.current_price` into `order_items.unit_price`.

## Why Hyperdrive + query caching OFF + `NOBYPASSRLS`

- **Connection pooling (`HYPERDRIVE`):** Short-lived Workers would exhaust Postgres connection limits if every tool call opened its own direct origin connection. Hyperdrive pools connections across requests cleanly.
- **Query caching OFF (`--caching-disabled=true`):** Hyperdrive's SQL query cache keys on query text (`SELECT ... WHERE org_id = $1` or `set_config` side effects), NOT on session settings unless configured carefully; turning query caching OFF guarantees one company can never receive another company's cached rows.
- **SQL-created `stockroom_app` vs Neon Console roles:** Roles created in the Neon console join `neon_superuser` and receive `BYPASSRLS`, silently skipping RLS. Creating `stockroom_app` in [008_rls_and_app_role.sql](db/migrations/008_rls_and_app_role.sql) enforces `rolbypassrls = false`.

## Lesson 19.10 & 19.12 security checks

- **Closed RLS gaps:** Composite `(org_id, id)` primary & foreign keys; identical `"Order not found."` / `"Customer not found."` errors; `stockroom_app` has no `TRUNCATE`, DDL, `SECURITY DEFINER`, materialized views, or non-invoker views; `safeDbErrorMessage` strips raw Postgres details from logs and tool responses.
- **Which check catches which bug:**
  1. *Policy with `WITH CHECK (true)`:* caught by the cross-tenant **Data Matrix** (`tests/server.test.ts`), where Bob tries `INSERT` with Alice's `org_id`.
  2. *Query executed outside `forTenant`:* caught by the fail-closed Data Matrix check (`SELECT` without `set_config('app.tenant_id', ...)` returns `0` rows).
  3. *Business SQL missing `WHERE org_id`:* RLS still hides other companies' rows in runtime, so the **Query Safety Check** (`step-06 query & tenant-helper safety check` in `tests/server.test.ts`) statically asserts every business query in `index.ts` includes `org_id` and routes through `forTenant`.

## How to migrate, create Hyperdrive, seed, test, and deploy

```powershell
cd step-06-neon-production
npm install
npx wrangler d1 migrations apply learn-mcp-step-06-auth --local
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote
npm run migrate                                  # applies 001..008 on your step-06 Neon branch
npm run setup-role                               # sets stockroom_app password & prints app connection string
npx wrangler hyperdrive create learn-mcp-step-06-db --connection-string="<APP_CONNECTION_STRING>" --caching-disabled=true --binding=HYPERDRIVE --update-config
npm test                                         # runs auth, query safety audit, and RLS Data Matrix
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Client verification & screenshots

- **Live endpoint:** `https://learn-mcp-step-06.learningmcp.workers.dev/mcp`
- **Claude (`claude_mcp_6.png`, `claude_chat_6.png`):** Connected custom connector `Learningmcp_6` (`Authorization: Sign-in required`) showing read-only tools (`answer_business_question`, `compare_designs`, `describe_schema`, `get_order`, `get_sales_summary`, `list_orders`) and write tool (`create_order`). Verified `list_orders` cursor pagination across 2 pages (limit 3), `get_sales_summary` grouped by customer (15 orders / `366,170` total before the new order — Lahore Wholesale 6 / `174,750`, Karachi Foods 5 / `124,220`, Multan Mart 2 / `41,400`, Islamabad Grocers 2 / `25,800`), `get_order` to retrieve `productId`, and transactional `create_order` (`order-de18e8fe-bf47-4437-a45f-1294a12c52aa` for Lahore Wholesale: 2 × Sunflower Oil 2L at `700` = `1,400`).
- **ChatGPT (`chatgpt_mcp_6.png`, `chatgpt_chat_6.png`):** Connected custom plugin `Learning_mcp_6` (`1.0.0`, account `mahameherrr@gmail.com`). Verified `list_orders` pagination (page 1: 3 orders, `100,700`; page 2: 3 orders, `134,000`), `get_sales_summary` grouped by customer (13 orders / `363,370` total — Lahore Wholesale 4 / `171,950`, Karachi Foods 5 / `124,220`, Multan Mart 2 / `41,400`, Islamabad Grocers 2 / `25,800`), `get_order` (Sunflower Oil 2L at `700`), and `create_order` (`order-89064a1a-1609-44f0-a137-c3d7651b5fda`, total `1,400`).

## Practice questions

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C

## Reflection

- Learned:  In this step I learned how to make database access more production-ready using Cloudflare Hyperdrive and Neon. I learned about connection pooling, separate database branches, and least-privilege roles. Another important thing I learned was Row-Level Security (RLS) and how it protects company data at the database level.

- Hard:  Understanding Row-Level Security, especially how USING, WITH CHECK, and FORCE ROW LEVEL SECURITY work together, was challenging. I also needed to understand the company ID must be set inside each transaction when using pooled connections.

- Next:  I want to learn more about database security, advanced SQL queries, and testing. I also want to understand how to build reliable MCP tools that can safely handle real business data.
