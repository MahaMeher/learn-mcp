# TENANCY.md — Multi-Tenant Isolation Decision Record

## 1. Comparison of isolation models

| Dimension | Shared schema + RLS (*pool*) | Schema per tenant (*bridge*) | Database / Neon project per tenant (*silo*) |
| --- | --- | --- | --- |
| **Isolation strength** | Strong logical isolation enforced by Postgres `FORCE ROW LEVEL SECURITY` (`USING` + `WITH CHECK`). | Separate namespaces per company; still shares Postgres catalogs, roles, and compute. | Strongest isolation: separate database (or Neon project/branch), separate credentials, separate Hyperdrive config. |
| **Cost** | Lowest — hundreds of small distributors share one database & pool. | Medium — catalog bloat grows linearly with tenant count. | Highest — dedicated database and Hyperdrive binding per enterprise tenant. |
| **Migrations** | Run once per database. | Must loop every schema in order; harder rollback & tracking. | Same numbered migrations run via `npm run migrate:all` across shared + dedicated databases. |
| **Noisy neighbours** | Shared compute; mitigated with per-company rate limits and pagination. | Shared compute; heavy queries still impact neighbours. | Isolated compute/storage if on its own Neon project/database. |
| **Backups & restore** | Point-in-time restore affects everyone together. | Per-schema dump/restore possible but slower. | Clean per-tenant backup, restore, and offboarding (drop DB). |
| **Compliance** | Suitable for SMB customers when backed by `FORCE RLS` + audit tests. | Rarely satisfies strict "separate DB" enterprise clauses. | Meets enterprise data-residency / dedicated-storage requirements. |

## 2. Decision for Stockroom

- **Default tier (`shared`):** Shared tables in Neon with composite `(org_id, id)` primary/foreign keys, `ENABLE` + `FORCE ROW LEVEL SECURITY` bound to `NULLIF(current_setting('app.tenant_id', true), '')`, and least-privilege connector role `stockroom_app` (`rolbypassrls = false`).
- **Enterprise tier (`dedicated`):** Dedicated Neon database behind its own Hyperdrive binding (`ENTERPRISE_HYPERDRIVE`, query caching OFF), selected solely by `resolveTenantContext` via `ENTERPRISE_ORG_IDS` and routed inside `db.ts`. Tool handlers never know which tier they use.
- **No switch-company tool:** A token speaks for one company for its entire lifetime. Users belonging to multiple companies reconnect to choose another company.

## 3. Known limitation (email-less invitations)

`invite_member` writes a pending row into D1 `invitation` and returns `invitationId` without sending email. `/invitations/accept` accepts the invitation **only** when a signed-in user submits that exact ID and their email matches the invited email (`lower(email)`).

## 4. Every touchpoint carrying the tenant

- **Auth & `/mcp` entry (`tenant.ts`):** `resolveTenantContext` verifies token `sub` + `org_id`, re-reads D1 `member` on every call so removals/demotions apply immediately, and constructs `{ orgId, userId, role, tier, databaseBinding, requestId }`.
- **SQL layer (`db.ts`):** `forTenant(env, ctx, fn)` routes to `HYPERDRIVE` or `ENTERPRISE_HYPERDRIVE`, opens one transaction, and runs `set_config('app.tenant_id', $1, true)`.
- **Workers KV (`SETTINGS_KV`):** Always keyed with `tenantKey(ctx, "settings")` -> `org:<orgId>:settings`. Cleared on `update_company_settings`.
- **Durable Objects & background envelopes (`tenant.ts`):** `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`) and `TenantEnvelope` (`{ orgId, userId, requestId }`) ready for Steps 11–15.

## 5. Cross-tenant verification results (`tests/tenancy/isolation.test.ts`)

| Check | Result |
| --- | --- |
| `tenantKey` / `tenantObjectName` / `createTenantEnvelope` prefix & sanitize | Tested in `npm test` |
| No tool accepts `org_id`, `orgId`, `user_id`, or `userId` as input | Tested in `npm test` |
| Shared vs dedicated router selection (`HYPERDRIVE` vs `ENTERPRISE_HYPERDRIVE`) | Tested in `npm test` |
| `get_company_settings` & `update_company_settings` KV cache isolation per `org:<orgId>:settings` | Tested in `npm test` |
| Member calling admin-only tools (`update_company_settings`, `invite_member`, `remove_member`) -> `403` | Tested in `npm test` |
| Removed member calling `/mcp` with still-valid JWT -> immediate `403` | Tested in `npm test` |
| Live Postgres RLS & cross-tenant isolation across all tables + missing `WHERE` clause | Runs when `DATABASE_URL` & `APP_DATABASE_URL` are set in `.dev.vars` |
