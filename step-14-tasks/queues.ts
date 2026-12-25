import { forTenant } from "./db";
import {
  type Env,
  resolveTenantContext,
  type TenantEnvelope,
} from "./tenant";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-14-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-14-order-imports-dlq";

export const CSV_MAX_BYTES = 50 * 1024; // 50 KB safety limit while CSV travels in tool args
export const CSV_MAX_ROWS = 250;
export const IMPORT_BATCH_SIZE = 50;

export const REQUIRED_CSV_HEADERS = [
  "customerId",
  "productId",
  "quantity",
  "orderDate",
] as const;

export type RawImportRow = {
  rowNumber: number;
  customerId: string;
  productId: string;
  quantity: string;
  orderDate: string;
};

export type OrderImportMessage = {
  envelope: TenantEnvelope;
  importId: string;
  batchIndex: number;
  totalBatches: number;
  rows: RawImportRow[];
};

const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "member"]);

/**
 * Simple single-line CSV splitter that supports quoted fields.
 */
function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

export function parseAndValidateOrderCsv(
  csvText: string
): { ok: true; rows: RawImportRow[] } | { ok: false; error: string } {
  const byteLength = new TextEncoder().encode(csvText).byteLength;
  if (byteLength === 0) {
    return { ok: false, error: "CSV input is empty." };
  }
  if (byteLength > CSV_MAX_BYTES) {
    return {
      ok: false,
      error: `CSV exceeds the ${CSV_MAX_BYTES / 1024} KB limit for tool-argument imports. Split it into smaller files or wait for MCP File Uploads support.`,
    };
  }

  const lines = csvText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return {
      ok: false,
      error:
        "CSV must include a header row and at least one data row (customerId,productId,quantity,orderDate).",
    };
  }

  const headers = parseCsvLine(lines[0]);
  const missing = REQUIRED_CSV_HEADERS.filter((h) => !headers.includes(h));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `CSV is missing required header column(s): ${missing.join(", ")}. Expected: ${REQUIRED_CSV_HEADERS.join(",")}.`,
    };
  }

  const idx = {
    customerId: headers.indexOf("customerId"),
    productId: headers.indexOf("productId"),
    quantity: headers.indexOf("quantity"),
    orderDate: headers.indexOf("orderDate"),
  };

  const dataLines = lines.slice(1);
  if (dataLines.length > CSV_MAX_ROWS) {
    return {
      ok: false,
      error: `CSV has ${dataLines.length} rows, exceeding the maximum of ${CSV_MAX_ROWS} rows per import.`,
    };
  }

  const rows: RawImportRow[] = dataLines.map((line, i) => {
    const cols = parseCsvLine(line);
    return {
      rowNumber: i + 1,
      customerId: cols[idx.customerId] ?? "",
      productId: cols[idx.productId] ?? "",
      quantity: cols[idx.quantity] ?? "",
      orderDate: cols[idx.orderDate] ?? "",
    };
  });

  return { ok: true, rows };
}

export function chunkRows<T>(rows: T[], size = IMPORT_BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    batches.push(rows.slice(i, i + size));
  }
  return batches;
}

export function validateImportRow(
  row: RawImportRow
):
  | { ok: true; customerId: string; productId: string; quantity: number; orderDate: string }
  | { ok: false; reason: string } {
  if (!row.customerId.trim()) return { ok: false, reason: "Missing customerId." };
  if (!row.productId.trim()) return { ok: false, reason: "Missing productId." };
  const qty = Number(row.quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) {
    return { ok: false, reason: `Invalid quantity "${row.quantity}" (expected integer 1..10000).` };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.orderDate)) {
    return { ok: false, reason: `Invalid orderDate "${row.orderDate}" (expected YYYY-MM-DD).` };
  }
  const parsedDate = Date.parse(`${row.orderDate}T00:00:00Z`);
  if (Number.isNaN(parsedDate)) {
    return { ok: false, reason: `Unparseable orderDate "${row.orderDate}".` };
  }
  return {
    ok: true,
    customerId: row.customerId.trim(),
    productId: row.productId.trim(),
    quantity: qty,
    orderDate: row.orderDate,
  };
}

function isTransientDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("connection") ||
    msg.includes("econnreset") ||
    msg.includes("too many clients") ||
    msg.includes("57p01") ||
    msg.includes("53300")
  );
}

async function refreshImportStatus(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> },
  orgId: string,
  importId: string
) {
  const stats = await client.query(
    `SELECT
       i.total_rows,
       i.status AS current_status,
       COUNT(r.row_number) FILTER (WHERE r.status = 'imported')::int AS imported_count,
       COUNT(r.row_number) FILTER (WHERE r.status IN ('failed', 'refused'))::int AS failed_count,
       COUNT(r.row_number) FILTER (WHERE r.status = 'refused')::int AS refused_count
     FROM imports i
     LEFT JOIN import_row_results r
       ON r.org_id = i.org_id AND r.import_id = i.id
     WHERE i.org_id = $1 AND i.id = $2
     GROUP BY i.total_rows, i.status`,
    [orgId, importId]
  );

  const row = stats.rows[0];
  if (!row) return;

  const total = Number(row.total_rows ?? 0);
  const imported = Number(row.imported_count ?? 0);
  const failed = Number(row.failed_count ?? 0);
  const refused = Number(row.refused_count ?? 0);
  const currentStatus = String(row.current_status ?? "processing");

  let nextStatus = "processing";
  if (currentStatus === "refused" || refused > 0) {
    nextStatus = "refused";
  } else if (imported + failed >= total) {
    nextStatus = failed > 0 ? "completed_with_errors" : "completed";
  }

  await client.query(
    `UPDATE imports
     SET processed_rows = $3,
         failed_rows = $4,
         status = $5,
         updated_at = now()
     WHERE org_id = $1 AND id = $2`,
    [orgId, importId, imported, failed, nextStatus]
  );
}

/**
 * Consumes a single OrderImportMessage safely:
 * 1. Re-checks live D1 membership and role from the message's tenant envelope.
 * 2. Marks remaining rows refused if the starter was removed or demoted mid-import.
 * 3. Inserts valid rows idempotently keyed by (org_id, import_id, row_number).
 * 4. Records row-level validation failures without retrying permanent errors.
 */
export async function processOrderImportMessage(
  msgBody: OrderImportMessage,
  env: Env
): Promise<{ status: "ok" | "refused" }> {
  const { envelope, importId, rows } = msgBody;
  if (!envelope?.orgId || !envelope?.userId || !importId) {
    throw new Error("Malformed OrderImportMessage: missing tenant envelope or importId.");
  }

  // Authority at run time: re-check live membership & role in D1 before touching business data.
  const tenantCtx = await resolveTenantContext({
    env,
    userId: envelope.userId,
    orgId: envelope.orgId,
    requestId: envelope.requestId,
  });

  if (!tenantCtx || !ALLOWED_IMPORT_ROLES.has(tenantCtx.role)) {
    const refusalReason = !tenantCtx
      ? "Caller is no longer an active member of this company; batch refused."
      : `Caller role "${tenantCtx.role}" is no longer authorized to import orders; batch refused.`;

    // Use a minimal context strictly scoped to the envelope orgId to mark the import refused.
    const fallbackCtx = {
      orgId: envelope.orgId,
      userId: envelope.userId,
      role: "refused",
      tier: "shared" as const,
      databaseBinding: "HYPERDRIVE" as const,
      requestId: envelope.requestId,
    };

    await forTenant(env, fallbackCtx, async (client) => {
      const check = await client.query(
        `SELECT id FROM imports WHERE org_id = $1 AND id = $2 LIMIT 1`,
        [envelope.orgId, importId]
      );
      if (check.rows.length === 0) return;

      for (const row of rows) {
        await client.query(
          `INSERT INTO import_row_results (org_id, import_id, row_number, status, reason)
           VALUES ($1, $2, $3, 'refused', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [envelope.orgId, importId, row.rowNumber, refusalReason]
        );
      }

      await client.query(
        `UPDATE imports
         SET status = 'refused',
             error_summary = $3,
             updated_at = now()
         WHERE org_id = $1 AND id = $2`,
        [envelope.orgId, importId, refusalReason]
      );
      await refreshImportStatus(client, envelope.orgId, importId);
    });

    return { status: "refused" };
  }

  await forTenant(env, tenantCtx, async (client) => {
    // Verify the import belongs to the envelope's company.
    const impRes = await client.query(
      `SELECT id FROM imports WHERE org_id = $1 AND id = $2 LIMIT 1`,
      [tenantCtx.orgId, importId]
    );
    if (impRes.rows.length === 0) {
      throw new Error(`Import ${importId} not found for company.`);
    }

    for (const rawRow of rows) {
      // Idempotency guard: if this row was already recorded, skip silently.
      const exists = await client.query(
        `SELECT 1 FROM import_row_results WHERE org_id = $1 AND import_id = $2 AND row_number = $3 LIMIT 1`,
        [tenantCtx.orgId, importId, rawRow.rowNumber]
      );
      if (exists.rows.length > 0) continue;

      const parsed = validateImportRow(rawRow);
      if (!parsed.ok) {
        await client.query(
          `INSERT INTO import_row_results (org_id, import_id, row_number, status, reason)
           VALUES ($1, $2, $3, 'failed', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [tenantCtx.orgId, importId, rawRow.rowNumber, parsed.reason]
        );
        continue;
      }

      const custRes = await client.query<{ id: string }>(
        `SELECT id FROM customers WHERE org_id = $1 AND id = $2 LIMIT 1`,
        [tenantCtx.orgId, parsed.customerId]
      );
      if (custRes.rows.length === 0) {
        await client.query(
          `INSERT INTO import_row_results (org_id, import_id, row_number, status, reason)
           VALUES ($1, $2, $3, 'failed', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [tenantCtx.orgId, importId, rawRow.rowNumber, `Customer "${parsed.customerId}" not found.`]
        );
        continue;
      }

      const prodRes = await client.query<{ id: string; current_price: string }>(
        `SELECT id, current_price::TEXT AS current_price FROM products WHERE org_id = $1 AND id = $2 AND active = true LIMIT 1`,
        [tenantCtx.orgId, parsed.productId]
      );
      if (prodRes.rows.length === 0) {
        await client.query(
          `INSERT INTO import_row_results (org_id, import_id, row_number, status, reason)
           VALUES ($1, $2, $3, 'failed', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [tenantCtx.orgId, importId, rawRow.rowNumber, `Product "${parsed.productId}" not found or inactive.`]
        );
        continue;
      }

      // Deterministic order ID keyed by (importId, rowNumber) prevents duplicates on retry.
      const orderId = `imp-${importId}-r${rawRow.rowNumber}`;
      const unitPrice = Number(prodRes.rows[0].current_price);
      const totalAmount = Number(((Math.round(unitPrice * 100) * parsed.quantity) / 100).toFixed(2));

      await client.query(
        `INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status, total_amount)
         VALUES ($1, $2, $3, $4, $5::date, 'completed', $6)
         ON CONFLICT (org_id, id) DO NOTHING`,
        [tenantCtx.orgId, orderId, tenantCtx.userId, parsed.customerId, parsed.orderDate, totalAmount]
      );
      await client.query(
        `INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, id) DO NOTHING`,
        [tenantCtx.orgId, `oi-${orderId}`, orderId, parsed.productId, parsed.quantity, unitPrice]
      );
      await client.query(
        `INSERT INTO import_row_results (org_id, import_id, row_number, status, order_id)
         VALUES ($1, $2, $3, 'imported', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [tenantCtx.orgId, importId, rawRow.rowNumber, orderId]
      );
    }

    await refreshImportStatus(client, tenantCtx.orgId, importId);
  });

  return { status: "ok" };
}

/**
 * Dead-letter queue handler: marks exhausted messages' rows as failed so imports
 * never hang indefinitely in "processing" state.
 */
export async function processDeadLetterImportMessage(
  msgBody: OrderImportMessage,
  env: Env
): Promise<void> {
  const { envelope, importId, rows } = msgBody;
  if (!envelope?.orgId || !importId) return;

  const fallbackCtx = {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: "dlq",
    tier: "shared" as const,
    databaseBinding: "HYPERDRIVE" as const,
    requestId: envelope.requestId,
  };

  const reason = "Exceeded maximum queue retries (moved to dead-letter queue).";

  await forTenant(env, fallbackCtx, async (client) => {
    for (const row of rows) {
      await client.query(
        `INSERT INTO import_row_results (org_id, import_id, row_number, status, reason)
         VALUES ($1, $2, $3, 'failed', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [envelope.orgId, importId, row.rowNumber, reason]
      );
    }
    await client.query(
      `UPDATE imports SET error_summary = COALESCE(error_summary, $3), updated_at = now() WHERE org_id = $1 AND id = $2`,
      [envelope.orgId, importId, reason]
    );
    await refreshImportStatus(client, envelope.orgId, importId);
  });
}

export async function handleOrderImportQueue(
  batch: MessageBatch<OrderImportMessage>,
  env: Env
): Promise<void> {
  const isDlq = batch.queue === ORDER_IMPORTS_DLQ_NAME;

  for (const msg of batch.messages) {
    try {
      if (isDlq) {
        await processDeadLetterImportMessage(msg.body, env);
        msg.ack();
      } else {
        await processOrderImportMessage(msg.body, env);
        msg.ack();
      }
    } catch (err) {
      console.error(
        `queue(${batch.queue}) error:`,
        err instanceof Error ? err.message : "unknown"
      );
      if (!isDlq && isTransientDbError(err)) {
        msg.retry();
      } else {
        // Permanent error or DLQ handler error: ack so good messages in the batch are not replayed.
        msg.ack();
      }
    }
  }
}
