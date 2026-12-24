Live URL: https://learn-mcp-step-07.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-07` is deployed to Cloudflare Workers at `https://learn-mcp-step-07.learningmcp.workers.dev/mcp` with its own D1 auth database (`learn-mcp-step-07-auth`), KV namespace (`learn-mcp-step-07-settings`), Hyperdrive binding (`HYPERDRIVE`, id `4ad3c3cfdeb34805b3f66c53c529ced7`), `TENANCY.md` decision record, `tenant.ts` helpers & router, company tools (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`), cross-tenant suite passing in `tests/tenancy/isolation.test.ts` (5/5), and screenshots saved (`claude_mcp_7.png`, `claude_chat_7.png`, `chatgpt_mcp_7.png`, `chatgpt_chat_7.png`).

# Step 07: Multi-Tenant MCP Servers and Databases — Notes

## What was built

- Copied Step 06 into `step-07-multi-tenancy/` as Worker `learn-mcp-step-07` (`compatibility_date = "2026-12-20"`).
- Added [TENANCY.md](TENANCY.md) comparing pool (shared schema + RLS), bridge (schema per tenant), and silo (database per tenant).
- Built [tenant.ts](tenant.ts) resolving `{ orgId, userId, role, tier, databaseBinding, requestId }` once per request from the verified JWT + fresh D1 `member` check, plus reusable helpers: `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx)`, and `TenantEnvelope`.
- Built the tenant router in [db.ts](db.ts) choosing `HYPERDRIVE` (shared tier) or `ENTERPRISE_HYPERDRIVE` (dedicated tier) transparently behind `forTenant(env, ctx, fn)`.
- Added [009_tenants_and_settings.sql](db/migrations/009_tenants_and_settings.sql) creating `tenants` and `company_settings` with `FORCE ROW LEVEL SECURITY` and least-privilege grants, plus `npm run migrate:all` in [db/migrate.mjs](db/migrate.mjs) to migrate both shared and dedicated databases.
- Added company tools in [index.ts](index.ts): `list_my_companies`, `get_company_settings`, admin-only `update_company_settings` (cached under `org:<orgId>:settings` in `SETTINGS_KV`), admin-only `invite_member` (paired with `/invitations/accept`), and admin-only `remove_member`.
- Added cross-tenant test suite in [tests/tenancy/isolation.test.ts](tests/tenancy/isolation.test.ts).

## How to migrate, test, and deploy

```powershell
cd step-07-multi-tenancy
npm install
npx wrangler d1 migrations apply learn-mcp-step-07-auth --local
npx wrangler d1 migrations apply learn-mcp-step-07-auth --remote
npm run migrate:all
npm run setup-role
npm run typecheck
npm test
npx wrangler hyperdrive create learn-mcp-step-07-db --connection-string="<APP_DATABASE_URL>" --caching-disabled=true --binding=HYPERDRIVE --update-config
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Client verification & screenshots

- **Live endpoint:** `https://learn-mcp-step-07.learningmcp.workers.dev/mcp`
- **Claude (`claude_mcp_7.png`, `claude_chat_7.png`):** Connected custom connector `Learningmcp_7` (`Authorization: Sign-in required`) showing all 8 read-only tools and 4 write/delete tools (`create_order`, `invite_member`, `remove_member`, `update_company_settings`). Verified `list_my_companies` (`maha's Company`, `maha-c2c2c0`, role `admin`), `get_company_settings` & `update_company_settings` (`USD`, fiscal year start `4`, sales threshold `25,000`), `list_orders` (limit 3: Lahore Wholesale `28,000`, Karachi Foods `51,700`, Multan Mart `21,000`), `get_order("nonexistent-other-company-order")` returning identical `"Order not found."`, and `invite_member` for `teammate@stockroom.example` (`member`, invitation ID `82e311f7-3039-4e25-83ac-c5608e45c218`).
- **ChatGPT (`chatgpt_mcp_7.png`, `chatgpt_chat_7.png`):** Connected custom plugin `learning_mcp_7` (`1.0.0`, account `mahameherrr@gmail.com`). Verified `list_my_companies` (`maha's Company`, role `Admin`), `get_company_settings` before update (`PKR`, July/7, `50,000`), `update_company_settings` + re-check (`USD`, April/4, `25,000`), `list_orders` (limit 3, total `100,700`), `get_order("nonexistent-other-company-order")` returning `"Order not found."`, and `invite_member` for `teammate@stockroom.example` (`member`, invitation ID `ed1d2b11-4031-4acc-9b7d-35b1e701f6b9`).

## Practice questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C, 11 A, 12 B, 13 D, 14 A, 15 D

## Reflection

- Learned: I learned about multi-tenant MCP servers and the three database isolation models. We used tenant context to keep each company's data separate. The company identity comes from the verified token, and the tenant router selects the correct database. We also used tenant-scoped keys for storing company settings.

- Hard:  The tenant context and database routing were a little confusing at first. I understood the process by going through how the verified token provides the company identity and how that context is used across different tools. Cross-tenant testing also helped me understand that each company must only access its own data.

- Next: I will practice working with shared and dedicated databases, and testing access between different companies. I also want to improve my understanding of multi-tenant security and background tasks.
