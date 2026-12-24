import { Client } from "pg";
import type { AuthEnv } from "./auth";

export type HyperdriveBinding = {
  connectionString: string;
};

export type Env = AuthEnv & {
  HYPERDRIVE?: HyperdriveBinding;
  DATABASE_URL?: string;
};

export type TenantDbContext = {
  env: Env;
  orgId: string;
};

/**
 * Strips database error noise so row values or table constraints never leak in tool errors or logs.
 */
export function safeDbErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && /not configured/i.test(err.message)) {
    return err.message;
  }
  return fallback;
}

function resolveConnectionString(env: Env): string {
  const hyperdriveUrl = env.HYPERDRIVE?.connectionString?.trim();
  if (hyperdriveUrl) return hyperdriveUrl;

  const fallbackUrl = env.DATABASE_URL?.trim();
  if (fallbackUrl && !fallbackUrl.includes("user:password@localhost")) {
    return fallbackUrl;
  }

  throw new Error(
    "Database connection is not configured. Bind HYPERDRIVE (production) or set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE / DATABASE_URL."
  );
}

/**
 * Single entry point for business Postgres access:
 * 1. Connects through Hyperdrive (or local dev string).
 * 2. Opens one transaction (BEGIN ... COMMIT/ROLLBACK).
 * 3. Sets transaction-local app.tenant_id via set_config('app.tenant_id', $1, true)
 *    strictly from the verified OAuth token's orgId so pooled connections never leak state.
 */
export async function forTenant<T>(
  ctx: TenantDbContext,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const connectionString = resolveConnectionString(ctx.env);
  let closing = false;

  const client = new Client({ connectionString });
  // Attach an error handler so dropped connections log rather than crashing the isolate;
  // ignore pg-cloudflare's expected close noise once client.end() begins.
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
