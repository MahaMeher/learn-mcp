import type { AuthEnv } from "./auth";
import type { OrderImportMessage } from "./queues";
import type { SalesReportParams } from "./report-workflow";
import type { UserState } from "./user-state";

export type TenantTier = "shared" | "dedicated";

/**
 * Resolved ONCE per request from the verified OAuth token + live D1 membership check.
 * Never accept orgId, userId, role, or tier from tool input.
 */
export type TenantContext = {
  orgId: string;
  userId: string;
  role: string;
  tier: TenantTier;
  databaseBinding: "HYPERDRIVE" | "ENTERPRISE_HYPERDRIVE";
  requestId: string;
};

/**
 * Carried inside every later queue message, Workflow param, task, and event
 * (steps 12-15) so async handlers can re-check membership & role before acting.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export type HyperdriveBinding = {
  connectionString: string;
};

export type Env = AuthEnv & {
  SETTINGS_KV: KVNamespace;
  USER_STATE: DurableObjectNamespace<UserState>;
  ORDER_IMPORTS_QUEUE?: Queue<OrderImportMessage>;
  SALES_REPORT_WORKFLOW?: Workflow<SalesReportParams>;
  AI?: Ai;
  HYPERDRIVE?: HyperdriveBinding;
  ENTERPRISE_HYPERDRIVE?: HyperdriveBinding;
  DATABASE_URL?: string;
  APP_DATABASE_URL?: string;
  ENTERPRISE_APP_DATABASE_URL?: string;
  ENTERPRISE_ORG_IDS?: string;
  USE_TEST_EMBEDDER?: string;
  SIMILARITY_THRESHOLD?: string;
};

function sanitizeSegment(part: string): string {
  const cleaned = part.trim().replace(/[:\s/\\]+/g, "-");
  if (!cleaned) {
    throw new Error("Tenant key segment cannot be empty.");
  }
  return cleaned;
}

/**
 * Builds a company-scoped KV key (`org:<orgId>:<part1>:<part2>...`).
 * Always starts with the verified tenant's orgId so two companies can never collide.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ctx.orgId.trim()) {
    throw new Error("TenantContext.orgId is required to build a tenant key.");
  }
  const safeParts = parts.map(sanitizeSegment);
  return [`org:${sanitizeSegment(ctx.orgId)}`, ...safeParts].join(":");
}

/**
 * Builds a tenant-scoped Durable Object name (`org:<orgId>` or `org:<orgId>:user:<userId>`).
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "company" | "user" = "user"
): string {
  if (!ctx.orgId.trim()) {
    throw new Error("TenantContext.orgId is required to build a Durable Object name.");
  }
  const base = `org:${sanitizeSegment(ctx.orgId)}`;
  if (scope === "company") return base;
  if (!ctx.userId.trim()) {
    throw new Error("TenantContext.userId is required for a user-scoped Durable Object name.");
  }
  return `${base}:user:${sanitizeSegment(ctx.userId)}`;
}

/**
 * Creates a TenantEnvelope for background queues, Workflows, Tasks, and Events.
 */
export function createTenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
  };
}

/**
 * Validates that an admin action is allowed under the live D1 role.
 */
export function isTenantAdmin(ctx: Pick<TenantContext, "role">): boolean {
  return ctx.role === "admin" || ctx.role === "owner";
}

function parseEnterpriseOrgIds(raw: string | undefined): Set<string> {
  if (!raw?.trim()) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

/**
 * Resolves the tenant context once per request after JWT verification and live D1 membership check.
 * Re-reads role from D1 on every request so removals and demotions take effect immediately.
 */
export async function resolveTenantContext(opts: {
  env: Env;
  userId: string;
  orgId: string;
  requestId?: string;
}): Promise<TenantContext | null> {
  const { env, userId, orgId } = opts;
  if (!userId.trim() || !orgId.trim()) return null;

  const membership = await env.AUTH_DB.prepare(
    `SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1`
  )
    .bind(userId, orgId)
    .first<{ organizationId: string; role: string }>();

  if (!membership) return null;

  const enterpriseOrgs = parseEnterpriseOrgIds(env.ENTERPRISE_ORG_IDS);
  const isDedicated = enterpriseOrgs.has(orgId);

  return {
    orgId: membership.organizationId,
    userId,
    role: membership.role,
    tier: isDedicated ? "dedicated" : "shared",
    databaseBinding: isDedicated ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE",
    requestId: opts.requestId || crypto.randomUUID(),
  };
}
