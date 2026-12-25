import { DurableObject } from "cloudflare:workers";
import { type Env, type TenantContext, tenantObjectName } from "./tenant";

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const RATE_LIMIT_MAX_WRITES = 20;
export const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute

export type DraftItem = {
  productId: string;
  quantity: number;
};

export type DraftOrder = {
  draftId: string;
  customerId: string | null;
  orderDate: string | null;
  items: DraftItem[];
  updatedAt: string;
};

export type RateLimitCheckResult =
  | { allowed: true; remaining: number; limit: number; resetAt: string }
  | {
      allowed: false;
      remaining: 0;
      limit: number;
      resetAt: string;
      retryAfterSeconds: number;
    };

const DRAFT_KEY = "draft_order";
const RATE_LIMIT_KEY = "write_rate_limit";

type RateLimitState = {
  windowStartMs: number;
  count: number;
};

/**
 * One Durable Object instance per verified (company, user) pair:
 * name = tenantObjectName(ctx, "user") -> "org:<orgId>:user:<userId>".
 *
 * Holds strongly consistent draft order state and an exact per-user write rate limit.
 * Business records (committed orders) stay in Neon Postgres under RLS.
 */
export class UserState extends DurableObject<Env> {
  async checkAndConsumeWriteLimit(): Promise<RateLimitCheckResult> {
    const now = Date.now();
    const existing = await this.ctx.storage.get<RateLimitState>(RATE_LIMIT_KEY);

    let state: RateLimitState;
    if (!existing || now - existing.windowStartMs >= RATE_LIMIT_WINDOW_MS) {
      state = { windowStartMs: now, count: 0 };
    } else {
      state = { windowStartMs: existing.windowStartMs, count: existing.count };
    }

    const resetAtMs = state.windowStartMs + RATE_LIMIT_WINDOW_MS;
    const resetAt = new Date(resetAtMs).toISOString();

    if (state.count >= RATE_LIMIT_MAX_WRITES) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        limit: RATE_LIMIT_MAX_WRITES,
        resetAt,
        retryAfterSeconds,
      };
    }

    state.count += 1;
    await this.ctx.storage.put(RATE_LIMIT_KEY, state);

    return {
      allowed: true,
      remaining: Math.max(0, RATE_LIMIT_MAX_WRITES - state.count),
      limit: RATE_LIMIT_MAX_WRITES,
      resetAt,
    };
  }

  async getDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;
  }

  async addToDraft(input: {
    customerId?: string;
    orderDate?: string;
    productId?: string;
    quantity?: number;
  }): Promise<DraftOrder> {
    const existing = await this.ctx.storage.get<DraftOrder>(DRAFT_KEY);
    const items: DraftItem[] = existing ? existing.items.map((i) => ({ ...i })) : [];

    if (input.productId && input.quantity !== undefined) {
      const idx = items.findIndex((i) => i.productId === input.productId);
      if (idx >= 0) {
        items[idx] = {
          productId: input.productId,
          quantity: Math.min(10_000, items[idx].quantity + input.quantity),
        };
      } else {
        if (items.length >= 50) {
          throw new Error("Draft order cannot exceed 50 distinct products.");
        }
        items.push({ productId: input.productId, quantity: input.quantity });
      }
    }

    const next: DraftOrder = {
      draftId: existing?.draftId ?? `draft-${crypto.randomUUID()}`,
      customerId: input.customerId ?? existing?.customerId ?? null,
      orderDate: input.orderDate ?? existing?.orderDate ?? null,
      items,
      updatedAt: new Date().toISOString(),
    };

    await this.ctx.storage.put(DRAFT_KEY, next);
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_TTL_MS);
    return next;
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const existed = (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) !== undefined;
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared: existed };
  }

  /**
   * Automatically clears drafts left untouched for 24 hours.
   * When no requests arrive, the Durable Object hibernates/evicts with zero CPU usage
   * until Cloudflare invokes this alarm.
   */
  override async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>(DRAFT_KEY);
    if (!draft) return;

    const updatedMs = Date.parse(draft.updatedAt);
    if (Number.isNaN(updatedMs) || Date.now() - updatedMs >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete(DRAFT_KEY);
    } else {
      await this.ctx.storage.setAlarm(updatedMs + DRAFT_TTL_MS);
    }
  }
}

/**
 * Resolves the caller's UserState Durable Object stub strictly from the verified
 * TenantContext (`org:<orgId>:user:<userId>`), never from tool input.
 */
export function getUserStateStub(env: Env, ctx: TenantContext) {
  if (!env.USER_STATE) {
    throw new Error("USER_STATE Durable Object binding is not configured.");
  }
  const objectName = tenantObjectName(ctx, "user");
  const id = env.USER_STATE.idFromName(objectName);
  return env.USER_STATE.get(id);
}
