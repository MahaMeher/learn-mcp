import { Client } from "pg";
import type { Env, TenantContext } from "./tenant";

/**
 * Strips raw database errors so row values, constraints, or hostnames never leak.
 */
export function safeDbErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && /not configured/i.test(err.message)) {
    return err.message;
  }
  return fallback;
}

/**
 * Tenant router: picks either the shared Hyperdrive config or the dedicated enterprise
 * Hyperdrive config based solely on the verified TenantContext. Tools never know which tier they use.
 */
export function resolveTenantConnectionString(env: Env, ctx: TenantContext): string {
  if (ctx.tier === "dedicated") {
    const dedicated = env.ENTERPRISE_HYPERDRIVE?.connectionString?.trim();
    if (dedicated) return dedicated;

    const dedicatedFallback = env.ENTERPRISE_APP_DATABASE_URL?.trim();
    if (dedicatedFallback && !dedicatedFallback.includes("password@localhost")) {
      return dedicatedFallback;
    }
    // Fall back to shared only if enterprise binding is not yet provisioned in local dev.
  }

  const shared = env.HYPERDRIVE?.connectionString?.trim();
  if (shared) return shared;

  const appFallback = env.APP_DATABASE_URL?.trim();
  if (appFallback && !appFallback.includes("password@localhost")) {
    return appFallback;
  }

  const ownerFallback = env.DATABASE_URL?.trim();
  if (ownerFallback && !ownerFallback.includes("user:password@localhost")) {
    return ownerFallback;
  }

  throw new Error(
    "Database connection is not configured. Bind HYPERDRIVE (and ENTERPRISE_HYPERDRIVE for dedicated tenants) or configure .dev.vars."
  );
}

/**
 * Opens one transaction on the routed tenant database and sets transaction-local
 * `app.tenant_id` strictly from the verified TenantContext.
 */
export async function forTenant<T>(
  env: Env,
  ctx: TenantContext,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const connectionString = resolveTenantConnectionString(env, ctx);
  let closing = false;

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    if (closing && /socket has been closed/i.test(err.message)) return;
    console.error("Postgres client error:", err.message);
  });

  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}
