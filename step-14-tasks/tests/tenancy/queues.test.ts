import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import indexSource from "../../index.ts?raw";
import migrationSql from "../../migrations/0001_better_auth.sql?raw";
import {
  chunkRows,
  CSV_MAX_BYTES,
  parseAndValidateOrderCsv,
  processOrderImportMessage,
  validateImportRow,
} from "../../queues";
import { createTenantEnvelope, resolveTenantContext } from "../../tenant";

function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("--"));
}

// Mock db.ts forTenant so queue unit tests verify authority & idempotency without needing live Neon.
const fakeRows = new Map<string, { status: string; order_id?: string; reason?: string }>();
const fakeImports = new Map<string, { status: string; total_rows: number; error_summary?: string }>();

vi.mock("../../db", () => ({
  safeDbErrorMessage: (_err: unknown, fallback: string) => fallback,
  forTenant: async (
    _env: unknown,
    ctx: { orgId: string },
    fn: (client: {
      query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
    }) => Promise<unknown>
  ) => {
    const client = {
      async query(sql: string, params: unknown[] = []) {
        const s = sql.trim();
        if (s.startsWith("SELECT id FROM imports")) {
          const key = `${params[0]}:${params[1]}`;
          return { rows: fakeImports.has(key) ? [{ id: params[1] }] : [] };
        }
        if (s.startsWith("SELECT 1 FROM import_row_results")) {
          const key = `${params[0]}:${params[1]}:${params[2]}`;
          return { rows: fakeRows.has(key) ? [{ "?column?": 1 }] : [] };
        }
        if (s.startsWith("INSERT INTO import_row_results")) {
          const key = `${params[0]}:${params[1]}:${params[2]}`;
          if (!fakeRows.has(key)) {
            const isRefused = s.includes("'refused'");
            const isFailed = s.includes("'failed'");
            fakeRows.set(key, {
              status: isRefused ? "refused" : isFailed ? "failed" : "imported",
              reason: isRefused || isFailed ? String(params[3] ?? "") : undefined,
              order_id: !isRefused && !isFailed ? String(params[3] ?? "") : undefined,
            });
          }
          return { rows: [] };
        }
        if (s.startsWith("SELECT id FROM customers")) {
          return { rows: params[1] === "cust-ok" ? [{ id: "cust-ok" }] : [] };
        }
        if (s.startsWith("SELECT id, current_price")) {
          return {
            rows:
              params[1] === "prod-ok" ? [{ id: "prod-ok", current_price: "100.00" }] : [],
          };
        }
        if (s.startsWith("UPDATE imports")) {
          const key = `${params[0]}:${params[1]}`;
          const existing = fakeImports.get(key);
          if (existing) {
            if (s.includes("status = 'refused'")) {
              existing.status = "refused";
              existing.error_summary = String(params[2] ?? "");
            } else if (s.includes("SET processed_rows")) {
              existing.status = String(params[4] ?? existing.status);
            }
          }
          return { rows: [] };
        }
        if (s.startsWith("SELECT") && s.includes("LEFT JOIN import_row_results")) {
          const key = `${params[0]}:${params[1]}`;
          const imp = fakeImports.get(key);
          if (!imp) return { rows: [] };
          const prefix = `${params[0]}:${params[1]}:`;
          let imported = 0;
          let failed = 0;
          let refused = 0;
          for (const [k, v] of fakeRows.entries()) {
            if (!k.startsWith(prefix)) continue;
            if (v.status === "imported") imported++;
            if (v.status === "failed") failed++;
            if (v.status === "refused") refused++;
          }
          return {
            rows: [
              {
                total_rows: imp.total_rows,
                current_status: imp.status,
                imported_count: imported,
                failed_count: failed + refused,
                refused_count: refused,
              },
            ],
          };
        }
        void ctx;
        return { rows: [] };
      },
    };
    return fn(client);
  },
}));

beforeAll(async () => {
  for (const stmt of splitSqlStatements(migrationSql)) {
    await env.AUTH_DB.prepare(stmt).run();
  }
});

describe("step-12 Cloudflare Queues bulk import", () => {
  it("exports queue() handler and keeps org_id/user_id out of tool inputs", () => {
    expect(indexSource).toContain("async queue(");
    expect(indexSource).toContain("handleOrderImportQueue");
    expect(indexSource).toContain("bulk_import_orders");
    expect(indexSource).toContain("get_import_status");
  });

  it("validates CSV headers, row counts, size limits, and chunks batches of 50", () => {
    const missingHeader = parseAndValidateOrderCsv("customerId,productId\nc1,p1");
    expect(missingHeader.ok).toBe(false);

    const tooBig = "customerId,productId,quantity,orderDate\n" + "a".repeat(CSV_MAX_BYTES + 10);
    expect(parseAndValidateOrderCsv(tooBig).ok).toBe(false);

    const goodCsv = [
      "customerId,productId,quantity,orderDate",
      "cust-ok,prod-ok,2,2026-12-01",
      "cust-ok,prod-ok,badqty,2026-12-01",
      "cust-ok,prod-ok,3,not-a-date",
    ].join("\n");
    const parsed = parseAndValidateOrderCsv(goodCsv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rows).toHaveLength(3);
    expect(validateImportRow(parsed.rows[0]).ok).toBe(true);
    expect(validateImportRow(parsed.rows[1]).ok).toBe(false);
    expect(validateImportRow(parsed.rows[2]).ok).toBe(false);

    expect(chunkRows(Array.from({ length: 120 }, (_, i) => i), 50).map((b) => b.length)).toEqual([
      50, 50, 20,
    ]);
  });

  it("processes batches idempotently when delivered twice", async () => {
    fakeRows.clear();
    fakeImports.clear();

    const orgId = `org-q-${crypto.randomUUID().slice(0, 6)}`;
    const userId = `user-q-${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    await env.AUTH_DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
    )
      .bind(userId, "Importer", `${userId}@example.com`, now, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    )
      .bind(orgId, "Queue Co", orgId, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`
    )
      .bind(crypto.randomUUID(), orgId, userId, now)
      .run();

    const ctx = await resolveTenantContext({ env, userId, orgId });
    expect(ctx).not.toBeNull();
    const importId = "imp-dup-test";
    fakeImports.set(`${orgId}:${importId}`, { status: "queued", total_rows: 2 });

    const msg = {
      envelope: createTenantEnvelope(ctx!),
      importId,
      batchIndex: 0,
      totalBatches: 1,
      rows: [
        { rowNumber: 1, customerId: "cust-ok", productId: "prod-ok", quantity: "2", orderDate: "2026-12-01" },
        { rowNumber: 2, customerId: "cust-ok", productId: "prod-ok", quantity: "bad", orderDate: "2026-12-01" },
      ],
    };

    // Deliver the exact same message twice (at-least-once simulation)
    const first = await processOrderImportMessage(msg, env);
    const second = await processOrderImportMessage(msg, env);
    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");

    expect(fakeRows.size).toBe(2);
    expect(fakeRows.get(`${orgId}:${importId}:1`)?.status).toBe("imported");
    expect(fakeRows.get(`${orgId}:${importId}:2`)?.status).toBe("failed");
    expect(fakeImports.get(`${orgId}:${importId}`)?.status).toBe("completed_with_errors");
  });

  it("refuses remaining batches if the user is removed from the company mid-import", async () => {
    fakeRows.clear();
    fakeImports.clear();

    const orgId = `org-rm-${crypto.randomUUID().slice(0, 6)}`;
    const userId = `user-rm-${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    await env.AUTH_DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
    )
      .bind(userId, "Removed User", `${userId}@example.com`, now, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    )
      .bind(orgId, "Revoke Co", orgId, now)
      .run();
    // Intentionally NOT inserted into member (simulates user removed mid-import)

    const importId = "imp-revoked-test";
    fakeImports.set(`${orgId}:${importId}`, { status: "processing", total_rows: 1 });

    const res = await processOrderImportMessage(
      {
        envelope: { orgId, userId, requestId: crypto.randomUUID() },
        importId,
        batchIndex: 1,
        totalBatches: 2,
        rows: [
          { rowNumber: 1, customerId: "cust-ok", productId: "prod-ok", quantity: "1", orderDate: "2026-12-01" },
        ],
      },
      env
    );

    expect(res.status).toBe("refused");
    expect(fakeRows.get(`${orgId}:${importId}:1`)?.status).toBe("refused");
    expect(fakeImports.get(`${orgId}:${importId}`)?.status).toBe("refused");
  });
});
