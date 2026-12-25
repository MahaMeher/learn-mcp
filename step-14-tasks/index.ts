import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import { forTenant, safeDbErrorMessage } from "./db";
import {
  embed,
  getSimilarityThreshold,
  splitIntoPassages,
  toPgVectorLiteral,
} from "./embed";
import { renderConsentPage, renderLoginPage } from "./pages";
import {
  type Env,
  createTenantEnvelope,
  isTenantAdmin,
  resolveTenantContext,
  type TenantContext,
  tenantKey,
} from "./tenant";
import {
  chunkRows,
  CSV_MAX_BYTES,
  CSV_MAX_ROWS,
  handleOrderImportQueue,
  IMPORT_BATCH_SIZE,
  type OrderImportMessage,
  parseAndValidateOrderCsv,
} from "./queues";
import {
  createSkillsExtension,
  PLAYBOOK_MAX_FIELD_LENGTH,
} from "./skills";
import {
  getUserStateStub,
  RATE_LIMIT_MAX_WRITES,
  UserState,
} from "./user-state";
import {
  GenerateSalesReportWorkflow,
  REPORT_APPROVAL_EVENT_TYPE,
  type ReportApprovalEvent,
} from "./report-workflow";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
} from "./widgets-generated";

export { GenerateSalesReportWorkflow, UserState };

const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
const ORDER_FORM_URI = "ui://stockroom/order-form.html";

export type { Env };

const requestStorage = new AsyncLocalStorage<{ env: Env; ctx: TenantContext }>();

function getStore(): { env: Env; ctx: TenantContext } | undefined {
  return requestStorage.getStore();
}

function errorToolResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function unavailableResult() {
  return errorToolResult(
    "Authenticated tenant context is not available right now. Try again."
  );
}

/**
 * Checks the caller's exact per-user write rate limit in their UserState Durable Object.
 * Returns a clear, recoverable error tool result when the limit is exceeded.
 */
async function enforceWriteRateLimit(env: Env, ctx: TenantContext) {
  const stub = getUserStateStub(env, ctx);
  const res = await stub.checkAndConsumeWriteLimit();
  if (!res.allowed) {
    return errorToolResult(
      `Rate limit exceeded: you have reached the maximum of ${res.limit} write-tool calls per minute for your user account. Do not retry sooner — try again in ${res.retryAfterSeconds} second(s) (after ${res.resetAt}).`
    );
  }
  return null;
}

type CreateOrderInput = {
  customerId: string;
  orderDate?: string;
  items: Array<{ productId: string; quantity: number }>;
};

async function createOrderInNeon(env: Env, ctx: TenantContext, input: CreateOrderInput) {
  const { customerId, orderDate, items } = input;
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.productId)) {
      return { ok: false as const, error: "Duplicate productId in items." };
    }
    seen.add(item.productId);
  }

  const effectiveDate = orderDate ?? new Date().toISOString().slice(0, 10);
  const orderId = `order-${crypto.randomUUID()}`;

  const created = await forTenant(env, ctx, async (client) => {
    const custRes = await client.query(
      `SELECT id, name FROM customers WHERE org_id = $1 AND id = $2 LIMIT 1`,
      [ctx.orgId, customerId]
    );
    if (custRes.rows.length === 0) {
      return { error: "Customer not found." as const };
    }
    const productIds = items.map((i) => i.productId);
    const prodRes = await client.query(
      `SELECT id, name, current_price::TEXT AS current_price
       FROM products
       WHERE org_id = $1 AND id = ANY($2) AND active = true`,
      [ctx.orgId, productIds]
    );
    const prodMap = new Map(prodRes.rows.map((p) => [p.id, p]));
    if (productIds.some((id) => !prodMap.has(id))) {
      return { error: "One or more products were not found or are inactive." as const };
    }

    let totalCents = 0;
    const resolved = items.map((i) => {
      const p = prodMap.get(i.productId)!;
      const unitPrice = Number(p.current_price);
      const lineCents = Math.round(unitPrice * 100) * i.quantity;
      totalCents += lineCents;
      return {
        productId: p.id,
        productName: p.name,
        quantity: i.quantity,
        unitPrice,
        lineTotal: Number((lineCents / 100).toFixed(2)),
      };
    });
    const totalAmount = Number((totalCents / 100).toFixed(2));

    await client.query(
      `INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status, total_amount)
       VALUES ($1, $2, $3, $4, $5::date, 'completed', $6)`,
      [ctx.orgId, orderId, ctx.userId, custRes.rows[0].id, effectiveDate, totalAmount]
    );
    for (const line of resolved) {
      await client.query(
        `INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [ctx.orgId, `oi-${crypto.randomUUID()}`, orderId, line.productId, line.quantity, line.unitPrice]
      );
    }
    return {
      order: {
        id: orderId,
        orderDate: effectiveDate,
        customerId: custRes.rows[0].id,
        customerName: custRes.rows[0].name,
        status: "completed",
        totalAmount,
        items: resolved,
      },
    };
  });

  if ("error" in created) {
    return { ok: false as const, error: created.error ?? "Order validation failed." };
  }
  return { ok: true as const, order: created.order };
}

const describeSchemaOutputSchema = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          primaryKey: z.boolean(),
          foreignKey: z.string().nullable(),
          notNull: z.boolean(),
        })
      ),
    })
  ),
});

const businessQuestions = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "products_by_category",
  "orders_last_month",
  "sales_by_region",
  "repeated_customers",
  "average_order_value",
  "price_history_vs_catalog",
  "quarterly_revenue",
] as const;

type BusinessQuestion = (typeof businessQuestions)[number];

const compareQuestions = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "sales_by_region",
] as const;

type CompareQuestion = (typeof compareQuestions)[number];

const companySettingsSchema = z.object({
  currency: z.enum(["PKR", "USD", "EUR", "GBP"]),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesThreshold: z.number().nonnegative(),
  source: z.enum(["cache", "database", "default"]),
});

const BUSINESS_QUESTION_SQL: Record<BusinessQuestion, string> = {
  monthly_revenue: `
    SELECT to_char(order_date, 'YYYY-MM') AS month, COUNT(*)::int AS orders, SUM(total_amount)::float8 AS revenue
    FROM orders WHERE org_id = $1
    GROUP BY to_char(order_date, 'YYYY-MM') ORDER BY month
  `,
  top_products: `
    SELECT p.name AS product, SUM(oi.quantity)::int AS units_sold, SUM(oi.total_price)::float8 AS revenue
    FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.id = oi.product_id
    WHERE oi.org_id = $1 GROUP BY p.name ORDER BY revenue DESC, p.name ASC LIMIT 10
  `,
  best_customers: `
    SELECT c.name AS customer, c.city AS city, COUNT(DISTINCT o.id)::int AS order_count, SUM(o.total_amount)::float8 AS total_spent
    FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id
    WHERE o.org_id = $1 GROUP BY c.id, c.name, c.city ORDER BY total_spent DESC, c.name ASC LIMIT 10
  `,
  products_by_category: `
    SELECT cat.name AS category, COUNT(DISTINCT p.id)::int AS product_count, SUM(oi.quantity)::int AS units_sold, SUM(oi.total_price)::float8 AS revenue
    FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.id = oi.product_id
    JOIN categories cat ON cat.org_id = p.org_id AND cat.id = p.category_id
    WHERE oi.org_id = $1 GROUP BY cat.name ORDER BY revenue DESC, cat.name ASC
  `,
  orders_last_month: `
    SELECT o.id AS order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer, c.city AS city, o.total_amount::float8 AS total_amount
    FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id
    WHERE o.org_id = $1 AND o.order_date >= date_trunc('month', (SELECT MAX(order_date) FROM orders WHERE org_id = $1))::date
    ORDER BY o.order_date DESC, o.total_amount DESC LIMIT 20
  `,
  sales_by_region: `
    SELECT c.city AS region, COUNT(DISTINCT o.id)::int AS orders, COUNT(DISTINCT c.id)::int AS customers, SUM(o.total_amount)::float8 AS revenue
    FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id
    WHERE o.org_id = $1 GROUP BY c.city ORDER BY revenue DESC, c.city ASC
  `,
  repeated_customers: `
    SELECT c.name AS customer, c.city AS city, COUNT(DISTINCT o.id)::int AS order_count, SUM(o.total_amount)::float8 AS total_spent, to_char(MAX(o.order_date), 'YYYY-MM-DD') AS last_order
    FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id
    WHERE o.org_id = $1 GROUP BY c.id, c.name, c.city HAVING COUNT(DISTINCT o.id) > 1
    ORDER BY order_count DESC, total_spent DESC
  `,
  average_order_value: `
    SELECT COUNT(*)::int AS total_orders, ROUND(AVG(total_amount), 2)::float8 AS average_order_value,
      MIN(total_amount)::float8 AS min_order_value, MAX(total_amount)::float8 AS max_order_value, SUM(total_amount)::float8 AS total_revenue
    FROM orders WHERE org_id = $1
  `,
  price_history_vs_catalog: `
    SELECT p.name AS product, p.current_price::float8 AS catalog_price, MIN(oi.unit_price)::float8 AS min_sold_price,
      MAX(oi.unit_price)::float8 AS max_sold_price, COUNT(DISTINCT oi.unit_price)::int AS distinct_sale_prices
    FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.id = oi.product_id
    WHERE oi.org_id = $1 GROUP BY p.id, p.name, p.current_price ORDER BY distinct_sale_prices DESC, p.name ASC
  `,
  quarterly_revenue: `
    SELECT to_char(order_date, 'YYYY-"Q"Q') AS quarter, COUNT(*)::int AS orders, SUM(total_amount)::float8 AS revenue
    FROM orders WHERE org_id = $1 GROUP BY to_char(order_date, 'YYYY-"Q"Q') ORDER BY quarter
  `,
};

const FLAT_COMPARE_SQL: Record<CompareQuestion, string> = {
  monthly_revenue: `
    SELECT to_char(order_date, 'YYYY-MM') AS month, COUNT(*)::int AS row_count, SUM(quantity * unit_price)::float8 AS revenue
    FROM staging.flat_sales WHERE org_id = $1 GROUP BY to_char(order_date, 'YYYY-MM') ORDER BY month
  `,
  top_products: `
    SELECT product_name AS product, SUM(quantity)::int AS units_sold, SUM(quantity * unit_price)::float8 AS revenue
    FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_name ORDER BY revenue DESC, product_name ASC LIMIT 10
  `,
  best_customers: `
    SELECT customer_name AS customer, STRING_AGG(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities_in_rows,
      COUNT(*)::int AS order_lines, SUM(quantity * unit_price)::float8 AS total_spent
    FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY total_spent DESC, customer_name ASC LIMIT 10
  `,
  sales_by_region: `
    SELECT customer_city AS region, COUNT(*)::int AS order_lines, COUNT(DISTINCT customer_name)::int AS distinct_customer_names,
      SUM(quantity * unit_price)::float8 AS revenue
    FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_city ORDER BY revenue DESC, customer_city ASC
  `,
};

function formatRows(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "No rows returned for your company yet.";
  return rows
    .map((row) =>
      Object.entries(row)
        .map(([k, v]) => `${k}: ${v}`)
        .join(" | ")
    )
    .join("\n");
}

function encodeCursor(orderDate: string, id: string): string {
  return `${orderDate}|${id}`;
}

function decodeCursor(cursor: string): { orderDate: string; id: string } | null {
  const parts = cursor.split("|");
  if (parts.length !== 2) return null;
  const [orderDate, id] = parts;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate) || !id.trim()) return null;
  return { orderDate, id };
}

function renderInviteAcceptPage(message?: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Stockroom — Accept Invitation</title>
<style>body{font-family:system-ui,sans-serif;max-width:440px;margin:48px auto;padding:24px;border:1px solid #ddd;border-radius:12px}
input,button{width:100%;padding:10px;margin:8px 0;box-sizing:border-box}</style></head>
<body>
  <h2>Accept Company Invitation</h2>
  <p>Sign in first with the exact email address that was invited, then paste your invitation ID below.</p>
  ${message ? `<p><strong>${message}</strong></p>` : ""}
  <form method="POST" action="/invitations/accept">
    <label for="invitationId">Invitation ID</label>
    <input id="invitationId" name="invitationId" required placeholder="Paste invitation ID" />
    <button type="submit">Accept Invitation</button>
  </form>
</body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

const skillsExtension = createSkillsExtension(getStore);

export const handler = createMcpHandler(
  () => {
    const server = new McpServer({
      name: "learn-mcp-step-13",
      version: "1.0.0",
    });

    // Attach Skills over MCP extension (io.modelcontextprotocol/skills, cacheScope: "private")
    skillsExtension.attach(server);

    // -----------------------------------------------------------------------
    // MCP Apps UI resources (self-contained React bundles — no external CDNs)
    // -----------------------------------------------------------------------

    server.registerResource(
      "orders_table_widget",
      ORDERS_TABLE_URI,
      {
        title: "Stockroom Orders Table",
        description: "Interactive paginated sales orders table widget for list_orders.",
        mimeType: MCP_APP_MIME_TYPE,
      },
      async () => ({
        contents: [{ uri: ORDERS_TABLE_URI, mimeType: MCP_APP_MIME_TYPE, text: ORDERS_TABLE_HTML }],
      })
    );

    server.registerResource(
      "sales_chart_widget",
      SALES_CHART_URI,
      {
        title: "Stockroom Sales Chart",
        description: "Interactive sales revenue bar chart widget for get_sales_summary.",
        mimeType: MCP_APP_MIME_TYPE,
      },
      async () => ({
        contents: [{ uri: SALES_CHART_URI, mimeType: MCP_APP_MIME_TYPE, text: SALES_CHART_HTML }],
      })
    );

    server.registerResource(
      "order_form_widget",
      ORDER_FORM_URI,
      {
        title: "Stockroom Order Entry Form",
        description: "Interactive order entry form widget linked to create_order.",
        mimeType: MCP_APP_MIME_TYPE,
      },
      async () => ({
        contents: [{ uri: ORDER_FORM_URI, mimeType: MCP_APP_MIME_TYPE, text: ORDER_FORM_HTML }],
      })
    );

    // -----------------------------------------------------------------------
    // Semantic search tools (pgvector under FORCE RLS — cite or abstain)
    // -----------------------------------------------------------------------

    server.registerTool(
      "search_sales_policy",
      {
        title: "Search Sales Policy (Cite or Abstain)",
        description:
          "Search your company's sales policy documents by meaning using pgvector. Always cite the documentId and line number for every fact you use. If abstained is true, tell the user plainly that the policies do not cover the question.",
        inputSchema: z.object({
          question: z
            .string()
            .trim()
            .min(2)
            .max(500)
            .describe("The policy question in the user's own words."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(5)
            .default(3)
            .optional()
            .describe("Maximum passages to return (1-5, defaults to 3)."),
        }),
        outputSchema: z.object({
          abstained: z.boolean(),
          threshold: z.number(),
          message: z.string(),
          passages: z.array(
            z.object({
              documentId: z.string(),
              title: z.string(),
              line: z.number().int().positive(),
              content: z.string(),
              similarity: z.number(),
            })
          ),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ question, limit = 3 }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const threshold = getSimilarityThreshold(env);

        try {
          const [queryVec] = await embed(env, [question]);
          const vecLiteral = toPgVectorLiteral(queryVec);

          const rows = await forTenant(env, ctx, async (client) => {
            const res = await client.query<{
              document_id: string;
              title: string;
              line: number;
              content: string;
              similarity: number;
            }>(
              `
              SELECT
                p.document_id,
                d.title,
                p.line,
                p.content,
                (1 - (p.embedding <=> $2::vector))::float8 AS similarity
              FROM policy_passages p
              JOIN policy_documents d
                ON d.org_id = p.org_id
               AND d.document_id = p.document_id
              WHERE p.org_id = $1
              ORDER BY p.embedding <=> $2::vector ASC
              LIMIT $3
              `,
              [ctx.orgId, vecLiteral, limit]
            );
            return res.rows;
          });

          const matching = rows
            .filter((r) => Number(r.similarity) >= threshold)
            .map((r) => ({
              documentId: r.document_id,
              title: r.title,
              line: r.line,
              content: r.content,
              similarity: Number(Number(r.similarity).toFixed(4)),
            }));

          if (matching.length === 0) {
            const message =
              "No sales policy passage matched above the similarity threshold. Tell the user plainly that the company's policies do not cover this question — do not guess.";
            return {
              content: [{ type: "text" as const, text: message }],
              structuredContent: {
                abstained: true,
                threshold,
                message,
                passages: [],
              },
            };
          }

          const message =
            "Cite the documentId and line number for every policy rule used in your answer.";
          const lines = matching
            .map(
              (p) =>
                `[${p.documentId}:${p.line}] (similarity ${p.similarity.toFixed(3)}): ${p.content}`
            )
            .join("\n");

          return {
            content: [{ type: "text" as const, text: `${lines}\n\n${message}` }],
            structuredContent: {
              abstained: false,
              threshold,
              message,
              passages: matching,
            },
          };
        } catch (err) {
          console.error(
            "search_sales_policy error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to search sales policies."));
        }
      }
    );

    server.registerTool(
      "find_products",
      {
        title: "Find Products by Meaning",
        description:
          "Search your company's product catalog by meaning using product description embeddings in pgvector (for example 'something for cooking' or 'aromatic spice for tea').",
        inputSchema: z.object({
          query: z
            .string()
            .trim()
            .min(2)
            .max(300)
            .describe("What the user is looking for in plain language."),
          limit: z.number().int().min(1).max(10).default(5).optional(),
        }),
        outputSchema: z.object({
          count: z.number().int().nonnegative(),
          products: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              description: z.string(),
              currentPrice: z.number().positive(),
              similarity: z.number(),
            })
          ),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ query, limit = 5 }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        try {
          const [queryVec] = await embed(env, [query]);
          const vecLiteral = toPgVectorLiteral(queryVec);

          const rows = await forTenant(env, ctx, async (client) => {
            const res = await client.query<{
              id: string;
              name: string;
              description: string;
              current_price: number;
              similarity: number;
            }>(
              `
              SELECT
                id,
                name,
                COALESCE(description, name) AS description,
                current_price::float8 AS current_price,
                (1 - (description_embedding <=> $2::vector))::float8 AS similarity
              FROM products
              WHERE org_id = $1
                AND active = true
                AND description_embedding IS NOT NULL
              ORDER BY description_embedding <=> $2::vector ASC
              LIMIT $3
              `,
              [ctx.orgId, vecLiteral, limit]
            );
            return res.rows;
          });

          const products = rows.map((r) => ({
            id: r.id,
            name: r.name,
            description: r.description,
            currentPrice: Number(r.current_price),
            similarity: Number(Number(r.similarity).toFixed(4)),
          }));

          const text = products.length
            ? products
                .map(
                  (p) =>
                    `- ${p.name} (${p.currentPrice}, similarity ${p.similarity.toFixed(3)}): ${p.description}`
                )
                .join("\n")
            : "No embedded product descriptions found yet. Run `npm run embed` first.";

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { count: products.length, products },
          };
        } catch (err) {
          console.error("find_products error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to search products."));
        }
      }
    );

    server.registerTool(
      "add_policy_document",
      {
        title: "Add or Replace Policy Document (Admin)",
        description:
          "Split a policy document into one passage per rule, embed each passage, and replace the previous version of that document in one atomic transaction. Admin only.",
        inputSchema: z.object({
          documentId: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .regex(/^[a-zA-Z0-9._-]+$/, "Use letters, numbers, dots, underscores, or hyphens."),
          title: z.string().trim().min(1).max(200),
          content: z
            .string()
            .trim()
            .min(1)
            .max(20000)
            .describe("Markdown or plain-text policy rules, one rule per line (max 20,000 chars)."),
        }),
        outputSchema: z.object({
          documentId: z.string(),
          title: z.string(),
          passageCount: z.number().int().nonnegative(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ documentId, title, content }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        if (!isTenantAdmin(ctx)) {
          return errorToolResult(
            `403 Forbidden: role "${ctx.role}" cannot add or update policy documents. Admin role required.`
          );
        }

        const passages = splitIntoPassages(content);
        if (passages.length === 0) {
          return errorToolResult("Document contains no rule lines after removing blank lines and headings.");
        }
        if (passages.length > 200) {
          return errorToolResult("Document is too large (maximum 200 rule passages per document).");
        }

        try {
          const vectors = await embed(
            env,
            passages.map((p) => p.content)
          );

          await forTenant(env, ctx, async (client) => {
            await client.query(
              `INSERT INTO policy_documents (org_id, document_id, title, version, created_by, updated_at)
               VALUES ($1, $2, $3, 1, $4, now())
               ON CONFLICT (org_id, document_id) DO UPDATE SET
                 title = EXCLUDED.title,
                 version = policy_documents.version + 1,
                 created_by = EXCLUDED.created_by,
                 updated_at = now()`,
              [ctx.orgId, documentId, title, ctx.userId]
            );
            await client.query(
              `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
              [ctx.orgId, documentId]
            );
            for (let i = 0; i < passages.length; i++) {
              const p = passages[i];
              await client.query(
                `INSERT INTO policy_passages (org_id, id, document_id, line, content, embedding)
                 VALUES ($1, $2, $3, $4, $5, $6::vector)`,
                [
                  ctx.orgId,
                  `${documentId}-L${p.line}`,
                  documentId,
                  p.line,
                  p.content,
                  toPgVectorLiteral(vectors[i]),
                ]
              );
            }
          });

          return {
            content: [
              {
                type: "text" as const,
                text: `Stored policy document "${title}" (${documentId}) with ${passages.length} embedded passage(s).`,
              },
            ],
            structuredContent: {
              documentId,
              title,
              passageCount: passages.length,
            },
          };
        } catch (err) {
          console.error(
            "add_policy_document error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to store policy document."));
        }
      }
    );

    // -----------------------------------------------------------------------
    // Company & multi-tenancy tools (never accept org_id or user_id as input)
    // -----------------------------------------------------------------------

    server.registerTool(
      "list_my_companies",
      {
        title: "List My Companies",
        description:
          "List every company you belong to and show which company this OAuth token is currently scoped to. No tool can switch companies; to work in another company, reconnect and choose it at sign-in.",
        inputSchema: z.object({}),
        outputSchema: z.object({
          activeCompanyId: z.string(),
          activeRole: z.string(),
          companies: z.array(
            z.object({
              name: z.string(),
              slug: z.string(),
              role: z.string(),
              isActiveForThisToken: z.boolean(),
            })
          ),
          howToSwitch: z.string(),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const res = await env.AUTH_DB.prepare(
          `SELECT o.id, o.name, o.slug, m.role
           FROM member m
           JOIN organization o ON o.id = m.organizationId
           WHERE m.userId = ?
           ORDER BY o.name ASC`
        )
          .bind(ctx.userId)
          .all<{ id: string; name: string; slug: string; role: string }>();

        const companies = (res.results ?? []).map((r) => ({
          name: r.name,
          slug: r.slug,
          role: r.role,
          isActiveForThisToken: r.id === ctx.orgId,
        }));

        const lines = companies.map(
          (c) =>
            `- ${c.name} (${c.slug}) — role: ${c.role}${
              c.isActiveForThisToken ? " [ACTIVE]" : ""
            }`
        );

        const howToSwitch =
          "A token speaks for one company for its whole life. To work in another company, disconnect and reconnect this MCP server.";

        return {
          content: [{ type: "text" as const, text: `${lines.join("\n")}\n\n${howToSwitch}` }],
          structuredContent: {
            activeCompanyId: ctx.orgId,
            activeRole: ctx.role,
            companies,
            howToSwitch,
          },
        };
      }
    );

    server.registerTool(
      "get_company_settings",
      {
        title: "Get Company Settings",
        description:
          "Read your current company's currency, fiscal year start month, and sales alert threshold. Cached in Workers KV under org:<orgId>:settings.",
        inputSchema: z.object({}),
        outputSchema: companySettingsSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;
        const cacheKey = tenantKey(ctx, "settings");

        const cached = await env.SETTINGS_KV.get(cacheKey, "json");
        if (
          cached &&
          typeof cached === "object" &&
          "currency" in cached &&
          "fiscalYearStartMonth" in cached &&
          "salesThreshold" in cached
        ) {
          const parsed = cached as {
            currency: "PKR" | "USD" | "EUR" | "GBP";
            fiscalYearStartMonth: number;
            salesThreshold: number;
          };
          return {
            content: [
              {
                type: "text" as const,
                text: `Settings (cached): currency=${parsed.currency}, fiscalYearStartMonth=${parsed.fiscalYearStartMonth}, salesThreshold=${parsed.salesThreshold}.`,
              },
            ],
            structuredContent: { ...parsed, source: "cache" as const },
          };
        }

        const defaults = {
          currency: "PKR" as const,
          fiscalYearStartMonth: 1,
          salesThreshold: 50000,
        };

        try {
          const row = await forTenant(env, ctx, async (client) => {
            const res = await client.query<{
              currency: "PKR" | "USD" | "EUR" | "GBP";
              fiscal_year_start_month: number;
              sales_threshold: number;
            }>(
              `SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold
               FROM company_settings
               WHERE org_id = $1
               LIMIT 1`,
              [ctx.orgId]
            );
            return res.rows[0] ?? null;
          });

          const value = row
            ? {
                currency: row.currency,
                fiscalYearStartMonth: row.fiscal_year_start_month,
                salesThreshold: Number(row.sales_threshold),
              }
            : defaults;
          const source = row ? ("database" as const) : ("default" as const);

          await env.SETTINGS_KV.put(cacheKey, JSON.stringify(value), {
            expirationTtl: 300,
          });

          return {
            content: [
              {
                type: "text" as const,
                text: `Settings (${source}): currency=${value.currency}, fiscalYearStartMonth=${value.fiscalYearStartMonth}, salesThreshold=${value.salesThreshold}.`,
              },
            ],
            structuredContent: { ...value, source },
          };
        } catch (err) {
          console.error("get_company_settings error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to load company settings."));
        }
      }
    );

    server.registerTool(
      "update_company_settings",
      {
        title: "Update Company Settings (Admin)",
        description:
          "Update your company's currency, fiscal year start month, or sales threshold. Admin only; clears the company's KV settings cache immediately.",
        inputSchema: z.object({
          currency: z.enum(["PKR", "USD", "EUR", "GBP"]).optional(),
          fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
          salesThreshold: z.number().min(0).max(100_000_000).optional(),
        }),
        outputSchema: companySettingsSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ currency, fiscalYearStartMonth, salesThreshold }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        if (!isTenantAdmin(ctx)) {
          return errorToolResult(
            `403 Forbidden: role "${ctx.role}" cannot update company settings. Admin role required.`
          );
        }

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        try {
          const updated = await forTenant(env, ctx, async (client) => {
            const current = await client.query<{
              currency: "PKR" | "USD" | "EUR" | "GBP";
              fiscal_year_start_month: number;
              sales_threshold: number;
            }>(
              `SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold
               FROM company_settings WHERE org_id = $1 LIMIT 1`,
              [ctx.orgId]
            );
            const base = current.rows[0] ?? {
              currency: "PKR" as const,
              fiscal_year_start_month: 1,
              sales_threshold: 50000,
            };

            const nextCurrency = currency ?? base.currency;
            const nextFiscal = fiscalYearStartMonth ?? base.fiscal_year_start_month;
            const nextThreshold = salesThreshold ?? Number(base.sales_threshold);

            await client.query(
              `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by, updated_at)
               VALUES ($1, $2, $3, $4, $5, now())
               ON CONFLICT (org_id) DO UPDATE SET
                 currency = EXCLUDED.currency,
                 fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
                 sales_threshold = EXCLUDED.sales_threshold,
                 updated_by = EXCLUDED.updated_by,
                 updated_at = now()`,
              [ctx.orgId, nextCurrency, nextFiscal, nextThreshold, ctx.userId]
            );

            return {
              currency: nextCurrency,
              fiscalYearStartMonth: nextFiscal,
              salesThreshold: nextThreshold,
            };
          });

          // Clear cached settings so the next read pulls the fresh values.
          await env.SETTINGS_KV.delete(tenantKey(ctx, "settings"));

          return {
            content: [
              {
                type: "text" as const,
                text: `Updated settings: currency=${updated.currency}, fiscalYearStartMonth=${updated.fiscalYearStartMonth}, salesThreshold=${updated.salesThreshold}.`,
              },
            ],
            structuredContent: { ...updated, source: "database" as const },
          };
        } catch (err) {
          console.error("update_company_settings error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to update company settings."));
        }
      }
    );

    server.registerTool(
      "update_company_playbook",
      {
        title: "Update Company Playbook (Admin)",
        description:
          `Update your company's recorded sales targets, product terms, and sign-off steps (max ${PLAYBOOK_MAX_FIELD_LENGTH} chars each). Admin only. Values are stored as plain data and rendered inside quoted blocks in the company-playbook skill.`,
        inputSchema: z.object({
          salesTargets: z.string().trim().min(1).max(PLAYBOOK_MAX_FIELD_LENGTH).optional(),
          productTerms: z.string().trim().min(1).max(PLAYBOOK_MAX_FIELD_LENGTH).optional(),
          signOffSteps: z.string().trim().min(1).max(PLAYBOOK_MAX_FIELD_LENGTH).optional(),
        }),
        outputSchema: z.object({
          salesTargets: z.string(),
          productTerms: z.string(),
          signOffSteps: z.string(),
          updatedAt: z.string(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ salesTargets, productTerms, signOffSteps }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        if (!isTenantAdmin(ctx)) {
          return errorToolResult(
            `403 Forbidden: role "${ctx.role}" cannot update company playbook. Admin role required.`
          );
        }

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (
          salesTargets === undefined &&
          productTerms === undefined &&
          signOffSteps === undefined
        ) {
          return errorToolResult(
            "Provide at least one field to update: salesTargets, productTerms, or signOffSteps."
          );
        }

        try {
          const saved = await forTenant(env, ctx, async (client) => {
            const current = await client.query<{
              sales_targets: string;
              product_terms: string;
              sign_off_steps: string;
            }>(
              `SELECT sales_targets, product_terms, sign_off_steps
               FROM company_playbooks WHERE org_id = $1 LIMIT 1`,
              [ctx.orgId]
            );
            const base = current.rows[0] ?? {
              sales_targets: "No company sales targets recorded yet.",
              product_terms: "No company product terms recorded yet.",
              sign_off_steps: "No company sign-off steps recorded yet.",
            };

            const nextTargets = salesTargets ?? base.sales_targets;
            const nextTerms = productTerms ?? base.product_terms;
            const nextSignOff = signOffSteps ?? base.sign_off_steps;

            const up = await client.query<{ updated_at: string | Date }>(
              `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by, updated_at)
               VALUES ($1, $2, $3, $4, $5, now())
               ON CONFLICT (org_id) DO UPDATE SET
                 sales_targets = EXCLUDED.sales_targets,
                 product_terms = EXCLUDED.product_terms,
                 sign_off_steps = EXCLUDED.sign_off_steps,
                 updated_by = EXCLUDED.updated_by,
                 updated_at = now()
               RETURNING updated_at`,
              [ctx.orgId, nextTargets, nextTerms, nextSignOff, ctx.userId]
            );
            const ts = up.rows[0]?.updated_at;
            return {
              salesTargets: nextTargets,
              productTerms: nextTerms,
              signOffSteps: nextSignOff,
              updatedAt: ts instanceof Date ? ts.toISOString() : String(ts ?? new Date().toISOString()),
            };
          });

          return {
            content: [
              {
                type: "text" as const,
                text: "Updated company playbook. The company-playbook skill digest has changed so MCP clients will request re-approval on next load.",
              },
            ],
            structuredContent: saved,
          };
        } catch (err) {
          console.error(
            "update_company_playbook error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to update company playbook."));
        }
      }
    );

    server.registerTool(
      "invite_member",
      {
        title: "Invite Company Member (Admin)",
        description:
          "Create a pending invitation for a teammate to join your company. Admin only. No email is sent; share the returned invitationId so the invitee can accept it at /invitations/accept while signed in with that exact email.",
        inputSchema: z.object({
          email: z.string().trim().email().max(254),
          role: z.enum(["member", "admin"]).default("member"),
        }),
        outputSchema: z.object({
          invitationId: z.string(),
          email: z.string(),
          role: z.string(),
          status: z.string(),
          acceptPath: z.string(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ email, role }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        if (!isTenantAdmin(ctx)) {
          return errorToolResult(
            `403 Forbidden: role "${ctx.role}" cannot invite members. Admin role required.`
          );
        }

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        const invitationId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const createdAt = new Date().toISOString();

        await env.AUTH_DB.prepare(
          `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
        )
          .bind(invitationId, ctx.orgId, email.toLowerCase(), role, expiresAt, createdAt, ctx.userId)
          .run();

        return {
          content: [
            {
              type: "text" as const,
              text: `Invited ${email.toLowerCase()} as "${role}". Invitation ID: ${invitationId}. Have them sign in with that exact email and submit it at /invitations/accept.`,
            },
          ],
          structuredContent: {
            invitationId,
            email: email.toLowerCase(),
            role,
            status: "pending",
            acceptPath: "/invitations/accept",
          },
        };
      }
    );

    server.registerTool(
      "remove_member",
      {
        title: "Remove Company Member (Admin)",
        description:
          "Remove a member from your company by their email address. Admin only. Takes effect immediately on the member's next /mcp call because membership is re-checked in D1 on every request.",
        inputSchema: z.object({
          email: z.string().trim().email().max(254),
        }),
        outputSchema: z.object({
          removed: z.boolean(),
          email: z.string(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ email }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        if (!isTenantAdmin(ctx)) {
          return errorToolResult(
            `403 Forbidden: role "${ctx.role}" cannot remove members. Admin role required.`
          );
        }

        const normalizedEmail = email.toLowerCase();
        const target = await env.AUTH_DB.prepare(
          `SELECT m.id AS memberId, m.userId AS userId
           FROM member m
           JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? AND lower(u.email) = ?
           LIMIT 1`
        )
          .bind(ctx.orgId, normalizedEmail)
          .first<{ memberId: string; userId: string }>();

        if (!target) {
          return errorToolResult("Member not found in your company.");
        }
        if (target.userId === ctx.userId) {
          return errorToolResult("Admins cannot remove themselves from the active company.");
        }

        await env.AUTH_DB.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`)
          .bind(target.memberId, ctx.orgId)
          .run();

        return {
          content: [
            {
              type: "text" as const,
              text: `Removed ${normalizedEmail} from your company. Their next request will be denied immediately.`,
            },
          ],
          structuredContent: { removed: true, email: normalizedEmail },
        };
      }
    );

    // -----------------------------------------------------------------------
    // Sales tools (routed via forTenant — tools never know shared vs dedicated)
    // -----------------------------------------------------------------------

    server.registerTool(
      "describe_schema",
      {
        title: "Describe Sales Database Schema",
        description:
          "Inspect the normalized 3NF sales tables (customers, categories, products, orders, order_items, tenants, company_settings) including types, keys, and NOT NULL constraints.",
        inputSchema: z.object({}),
        outputSchema: describeSchemaOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const schemaQuery = `
          SELECT t.table_name, c.column_name, c.data_type, (c.is_nullable = 'NO') AS not_null,
            BOOL_OR(pk.column_name IS NOT NULL) AS is_primary_key,
            NULLIF(STRING_AGG(DISTINCT fk.foreign_ref, ', '), '') AS foreign_key
          FROM information_schema.tables t
          JOIN information_schema.columns c ON c.table_schema = t.table_schema AND c.table_name = t.table_name
          LEFT JOIN (
            SELECT ku.table_schema, ku.table_name, ku.column_name
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage ku ON ku.constraint_schema = tc.constraint_schema AND ku.constraint_name = tc.constraint_name
            WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public'
          ) pk ON pk.table_schema = t.table_schema AND pk.table_name = t.table_name AND pk.column_name = c.column_name
          LEFT JOIN (
            SELECT kcu.table_schema, kcu.table_name, kcu.column_name, ccu.table_name || '.' || ccu.column_name AS foreign_ref
            FROM information_schema.referential_constraints rc
            JOIN information_schema.key_column_usage kcu ON kcu.constraint_schema = rc.constraint_schema AND kcu.constraint_name = rc.constraint_name
            JOIN information_schema.key_column_usage ccu ON ccu.constraint_schema = rc.unique_constraint_schema AND ccu.constraint_name = rc.unique_constraint_name AND ccu.ordinal_position = kcu.position_in_unique_constraint
            WHERE kcu.table_schema = 'public'
          ) fk ON fk.table_schema = t.table_schema AND fk.table_name = t.table_name AND fk.column_name = c.column_name
          WHERE t.table_schema = 'public'
            AND t.table_name IN ('customers', 'categories', 'products', 'orders', 'order_items', 'tenants', 'company_settings')
          GROUP BY t.table_name, c.column_name, c.data_type, c.is_nullable, c.ordinal_position
          ORDER BY t.table_name, c.ordinal_position
        `;

        try {
          const result = await forTenant(env, ctx, (client) => client.query(schemaQuery));
          const map = new Map<string, Array<{ name: string; type: string; primaryKey: boolean; foreignKey: string | null; notNull: boolean }>>();
          for (const row of result.rows) {
            if (!map.has(row.table_name)) map.set(row.table_name, []);
            map.get(row.table_name)!.push({
              name: row.column_name,
              type: row.data_type,
              primaryKey: row.is_primary_key,
              foreignKey: row.foreign_key,
              notNull: row.not_null,
            });
          }
          const tables = Array.from(map.entries()).map(([name, columns]) => ({ name, columns }));
          const text = tables
            .map((t) => `${t.name}: ${t.columns.map((c) => `${c.name} (${c.type})${c.primaryKey ? " [PK]" : ""}${c.foreignKey ? ` -> ${c.foreignKey}` : ""}`).join(", ")}`)
            .join("\n");
          return { content: [{ type: "text" as const, text }], structuredContent: { tables } };
        } catch (err) {
          console.error("describe_schema error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to inspect database schema."));
        }
      }
    );

    server.registerTool(
      "list_orders",
      {
        title: "List Orders (Interactive Table)",
        description:
          "Show an interactive orders table widget in the chat with pagination, filters (date range, customer, product, status), and customerId values. Use this when the user asks to browse or list orders.",
        _meta: { ui: { resourceUri: ORDERS_TABLE_URI } },
        inputSchema: z.object({
          dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          customerName: z.string().trim().min(1).max(100).optional(),
          productName: z.string().trim().min(1).max(100).optional(),
          status: z.enum(["pending", "completed", "cancelled"]).optional(),
          limit: z.number().int().min(1).max(50).default(10).optional(),
          cursor: z.string().trim().min(1).max(200).optional(),
        }),
        outputSchema: z.object({
          count: z.number().int().nonnegative(),
          totalRevenueOnPage: z.number().nonnegative(),
          nextCursor: z.string().nullable(),
          orders: z.array(
            z.object({
              id: z.string(),
              orderDate: z.string(),
              customerId: z.string(),
              customerName: z.string(),
              city: z.string(),
              status: z.string(),
              itemCount: z.number().int().nonnegative(),
              totalAmount: z.number().nonnegative(),
            })
          ),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ dateFrom, dateTo, customerName, productName, status, limit = 10, cursor }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const decoded = cursor ? decodeCursor(cursor) : null;
        if (cursor && !decoded) return errorToolResult("Invalid pagination cursor.");

        const params: unknown[] = [ctx.orgId];
        const where: string[] = ["o.org_id = $1"];
        if (dateFrom) { params.push(dateFrom); where.push(`o.order_date >= $${params.length}::date`); }
        if (dateTo) { params.push(dateTo); where.push(`o.order_date <= $${params.length}::date`); }
        if (customerName) { params.push(`%${customerName}%`); where.push(`c.name ILIKE $${params.length}`); }
        if (productName) {
          params.push(`%${productName}%`);
          where.push(`EXISTS (SELECT 1 FROM order_items oi_f JOIN products p_f ON p_f.org_id = oi_f.org_id AND p_f.id = oi_f.product_id WHERE oi_f.org_id = o.org_id AND oi_f.order_id = o.id AND p_f.name ILIKE $${params.length})`);
        }
        if (status) { params.push(status); where.push(`o.status = $${params.length}`); }
        if (decoded) {
          params.push(decoded.orderDate, decoded.id);
          where.push(`(o.order_date < $${params.length - 1}::date OR (o.order_date = $${params.length - 1}::date AND o.id < $${params.length}))`);
        }
        params.push(limit + 1);

        const sql = `
          SELECT o.id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, o.customer_id,
            c.name AS customer_name, c.city AS city, o.status, COUNT(oi.id)::int AS item_count, o.total_amount::float8 AS total_amount
          FROM orders o
          JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id
          LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.id
          WHERE ${where.join(" AND ")}
          GROUP BY o.id, o.order_date, o.customer_id, c.name, c.city, o.status, o.total_amount
          ORDER BY o.order_date DESC, o.id DESC
          LIMIT $${params.length}
        `;

        try {
          const result = await forTenant(env, ctx, (client) => client.query(sql, params));
          const hasMore = result.rows.length > limit;
          const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
          const last = rows[rows.length - 1];
          const nextCursor = hasMore && last ? encodeCursor(last.order_date, last.id) : null;
          const orders = rows.map((r) => ({
            id: r.id, orderDate: r.order_date, customerId: r.customer_id, customerName: r.customer_name,
            city: r.city, status: r.status, itemCount: r.item_count, totalAmount: Number(r.total_amount),
          }));
          const totalRevenueOnPage = Number(orders.reduce((s, o) => s + o.totalAmount, 0).toFixed(2));
          return {
            content: [{ type: "text" as const, text: orders.length ? orders.map((o) => `- ${o.id} | ${o.orderDate} | ${o.customerName} (customerId: ${o.customerId}) | ${o.totalAmount} | ${o.status}`).join("\n") + (nextCursor ? `\nNext cursor: ${nextCursor}` : "") : "No matching orders found." }],
            structuredContent: { count: orders.length, totalRevenueOnPage, nextCursor, orders },
          };
        } catch (err) {
          console.error("list_orders error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to list orders."));
        }
      }
    );

    server.registerTool(
      "get_order",
      {
        title: "Get Order Details",
        description: "Read one sales order and its items within your company. Returns identical 'Order not found.' whether missing or belonging to another company.",
        inputSchema: z.object({ orderId: z.string().trim().min(1).max(128) }),
        outputSchema: z.object({
          id: z.string(), orderDate: z.string(), customerId: z.string(), customerName: z.string(),
          customerCity: z.string(), status: z.string(), totalAmount: z.number().nonnegative(),
          items: z.array(z.object({ id: z.string(), productId: z.string(), productName: z.string(), quantity: z.number().int().positive(), unitPrice: z.number().positive(), lineTotal: z.number().positive() })),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ orderId }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        try {
          const data = await forTenant(env, ctx, async (client) => {
            const hRes = await client.query(
              `SELECT o.id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, o.customer_id, c.name AS customer_name, c.city AS customer_city, o.status, o.total_amount::float8 AS total_amount
               FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id
               WHERE o.org_id = $1 AND o.id = $2 LIMIT 1`,
              [ctx.orgId, orderId]
            );
            if (hRes.rows.length === 0) return null;
            const h = hRes.rows[0];
            const iRes = await client.query(
              `SELECT oi.id, oi.product_id, p.name AS product_name, oi.quantity::int AS quantity, oi.unit_price::float8 AS unit_price, oi.total_price::float8 AS line_total
               FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.id = oi.product_id
               WHERE oi.org_id = $1 AND oi.order_id = $2 ORDER BY p.name ASC`,
              [ctx.orgId, orderId]
            );
            return {
              id: h.id, orderDate: h.order_date, customerId: h.customer_id, customerName: h.customer_name,
              customerCity: h.customer_city, status: h.status, totalAmount: Number(h.total_amount),
              items: iRes.rows.map((i) => ({ id: i.id, productId: i.product_id, productName: i.product_name, quantity: i.quantity, unitPrice: Number(i.unit_price), lineTotal: Number(i.line_total) })),
            };
          });
          if (!data) return errorToolResult("Order not found.");
          return {
            content: [{ type: "text" as const, text: [`Order ${data.id} (${data.orderDate}) — ${data.customerName} (customerId: ${data.customerId}, ${data.customerCity}) [${data.status}]`, ...data.items.map((i) => `- ${i.productName} (productId: ${i.productId}): ${i.quantity} x ${i.unitPrice} = ${i.lineTotal}`), `Total: ${data.totalAmount}`].join("\n") }],
            structuredContent: data,
          };
        } catch (err) {
          console.error("get_order error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to retrieve order."));
        }
      }
    );

    server.registerTool(
      "get_sales_summary",
      {
        title: "Get Sales Summary (Interactive Chart)",
        description:
          "Show an interactive sales revenue bar chart widget grouped by month, product, or customer. Use this when the user asks for charts, trends, or revenue summaries.",
        _meta: { ui: { resourceUri: SALES_CHART_URI } },
        inputSchema: z.object({
          groupBy: z.enum(["month", "product", "customer"]),
          limit: z.number().int().min(1).max(50).default(20).optional(),
        }),
        outputSchema: z.object({
          groupBy: z.enum(["month", "product", "customer"]),
          totalOrders: z.number().int().nonnegative(),
          totalRevenue: z.number().nonnegative(),
          groups: z.array(z.record(z.string(), z.unknown())),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ groupBy, limit = 20 }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const sqlMap = {
          month: `SELECT to_char(order_date, 'YYYY-MM') AS month, COUNT(*)::int AS orders, SUM(total_amount)::float8 AS revenue FROM orders WHERE org_id = $1 GROUP BY to_char(order_date, 'YYYY-MM') ORDER BY month ASC LIMIT $2`,
          product: `SELECT p.name AS product, SUM(oi.quantity)::int AS units_sold, SUM(oi.total_price)::float8 AS revenue FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.id = oi.product_id WHERE oi.org_id = $1 GROUP BY p.id, p.name ORDER BY revenue DESC LIMIT $2`,
          customer: `SELECT c.name AS customer, c.city AS city, COUNT(DISTINCT o.id)::int AS orders, SUM(o.total_amount)::float8 AS revenue FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id WHERE o.org_id = $1 GROUP BY c.id, c.name, c.city ORDER BY revenue DESC LIMIT $2`,
        };

        try {
          const { groups, totals } = await forTenant(env, ctx, async (client) => {
            const gRes = await client.query(sqlMap[groupBy], [ctx.orgId, limit]);
            const tRes = await client.query(`SELECT COUNT(*)::int AS total_orders, COALESCE(SUM(total_amount), 0)::float8 AS total_revenue FROM orders WHERE org_id = $1`, [ctx.orgId]);
            return { groups: gRes.rows, totals: tRes.rows[0] ?? { total_orders: 0, total_revenue: 0 } };
          });
          return {
            content: [{ type: "text" as const, text: `Sales summary by ${groupBy} (${totals.total_orders} orders, revenue ${totals.total_revenue}):\n${formatRows(groups)}` }],
            structuredContent: { groupBy, totalOrders: totals.total_orders, totalRevenue: Number(totals.total_revenue), groups },
          };
        } catch (err) {
          console.error("get_sales_summary error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to compute sales summary."));
        }
      }
    );

    server.registerTool(
      "create_order",
      {
        title: "Create Sales Order (Interactive Form)",
        description:
          "Show an interactive order-entry form widget or record a new sales order and its line items in one atomic transaction, copying products.current_price into order_items.unit_price.",
        _meta: { ui: { resourceUri: ORDER_FORM_URI } },
        inputSchema: z.object({
          customerId: z.string().trim().min(1).max(128),
          orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          items: z.array(z.object({ productId: z.string().trim().min(1).max(128), quantity: z.number().int().min(1).max(10000) })).min(1).max(50),
        }),
        outputSchema: z.object({
          id: z.string(), orderDate: z.string(), customerId: z.string(), customerName: z.string(),
          status: z.string(), totalAmount: z.number().nonnegative(),
          items: z.array(z.object({ productId: z.string(), productName: z.string(), quantity: z.number().int().positive(), unitPrice: z.number().positive(), lineTotal: z.number().positive() })),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      async ({ customerId, orderDate, items }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        try {
          const result = await createOrderInNeon(env, ctx, { customerId, orderDate, items });
          if (!result.ok) return errorToolResult(result.error);
          return {
            content: [{ type: "text" as const, text: `Created order ${result.order.id} (total: ${result.order.totalAmount}).` }],
            structuredContent: result.order,
          };
        } catch (err) {
          console.error("create_order error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to create order. No changes were saved."));
        }
      }
    );

    // -----------------------------------------------------------------------
    // Step 11: Per-user draft order tools backed by UserState Durable Object
    // -----------------------------------------------------------------------

    const draftOrderSchema = z.object({
      draftId: z.string(),
      customerId: z.string().nullable(),
      orderDate: z.string().nullable(),
      items: z.array(
        z.object({
          productId: z.string(),
          quantity: z.number().int().positive(),
        })
      ),
      updatedAt: z.string(),
    });

    server.registerTool(
      "add_to_draft",
      {
        title: "Add to Draft Order",
        description:
          `Save or update your in-progress draft order in your personal Durable Object (persists across messages; auto-clears after 24 hours idle). Provide customerId, orderDate, and/or productId+quantity. Subject to the ${RATE_LIMIT_MAX_WRITES} writes/min per-user limit.`,
        inputSchema: z.object({
          customerId: z.string().trim().min(1).max(128).optional(),
          orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          productId: z.string().trim().min(1).max(128).optional(),
          quantity: z.number().int().min(1).max(10000).optional(),
        }),
        outputSchema: draftOrderSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ customerId, orderDate, productId, quantity }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        if ((productId && quantity === undefined) || (!productId && quantity !== undefined)) {
          return errorToolResult("Provide both productId and quantity together when adding an item.");
        }
        if (!customerId && !orderDate && !productId) {
          return errorToolResult("Provide at least one of customerId, orderDate, or productId + quantity.");
        }

        try {
          const draft = await getUserStateStub(env, ctx).addToDraft({
            customerId,
            orderDate,
            productId,
            quantity,
          });
          const itemSummary = draft.items.length
            ? draft.items.map((i) => `${i.productId} x${i.quantity}`).join(", ")
            : "no items yet";
          return {
            content: [
              {
                type: "text" as const,
                text: `Updated draft ${draft.draftId} (customerId: ${draft.customerId ?? "not set"}, orderDate: ${draft.orderDate ?? "today on submit"}, items: ${itemSummary}).`,
              },
            ],
            structuredContent: draft,
          };
        } catch (err) {
          return errorToolResult(err instanceof Error ? err.message : "Failed to update draft order.");
        }
      }
    );

    server.registerTool(
      "view_draft",
      {
        title: "View Draft Order",
        description:
          "Read your current in-progress draft order from your personal Durable Object without modifying it or consuming a write-rate-limit token.",
        inputSchema: z.object({}),
        outputSchema: z.object({
          hasDraft: z.boolean(),
          draft: draftOrderSchema.nullable(),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const draft = await getUserStateStub(env, ctx).getDraft();
        if (!draft) {
          return {
            content: [{ type: "text" as const, text: "You have no active draft order." }],
            structuredContent: { hasDraft: false, draft: null },
          };
        }
        const lines = [
          `Draft ${draft.draftId} (updated ${draft.updatedAt})`,
          `Customer ID: ${draft.customerId ?? "not set"}`,
          `Order date: ${draft.orderDate ?? "today on submit"}`,
          draft.items.length
            ? `Items:\n${draft.items.map((i) => `- ${i.productId}: ${i.quantity}`).join("\n")}`
            : "Items: none yet",
        ];
        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          structuredContent: { hasDraft: true, draft },
        };
      }
    );

    server.registerTool(
      "clear_draft",
      {
        title: "Clear Draft Order",
        description:
          `Discard your current draft order and cancel its 24-hour cleanup alarm. Subject to the ${RATE_LIMIT_MAX_WRITES} writes/min per-user limit.`,
        inputSchema: z.object({}),
        outputSchema: z.object({
          cleared: z.boolean(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        const result = await getUserStateStub(env, ctx).clearDraft();
        return {
          content: [
            {
              type: "text" as const,
              text: result.cleared
                ? "Draft order cleared."
                : "There was no active draft order to clear.",
            },
          ],
          structuredContent: result,
        };
      }
    );

    server.registerTool(
      "submit_draft",
      {
        title: "Submit Draft Order",
        description:
          `Validate your saved draft order, create it permanently in Neon Postgres using create_order logic, and clear the draft ONLY after the order is saved. Subject to the ${RATE_LIMIT_MAX_WRITES} writes/min per-user limit.`,
        inputSchema: z.object({}),
        outputSchema: z.object({
          id: z.string(),
          orderDate: z.string(),
          customerId: z.string(),
          customerName: z.string(),
          status: z.string(),
          totalAmount: z.number().nonnegative(),
          items: z.array(
            z.object({
              productId: z.string(),
              productName: z.string(),
              quantity: z.number().int().positive(),
              unitPrice: z.number().positive(),
              lineTotal: z.number().positive(),
            })
          ),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async () => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        const stub = getUserStateStub(env, ctx);
        const draft = await stub.getDraft();
        if (!draft) {
          return errorToolResult("No draft order found. Use add_to_draft first.");
        }
        if (!draft.customerId) {
          return errorToolResult("Draft is missing customerId. Call add_to_draft with customerId first.");
        }
        if (draft.items.length === 0) {
          return errorToolResult("Draft has no items. Call add_to_draft with productId and quantity first.");
        }

        try {
          const result = await createOrderInNeon(env, ctx, {
            customerId: draft.customerId,
            orderDate: draft.orderDate ?? undefined,
            items: draft.items,
          });
          if (!result.ok) {
            return errorToolResult(result.error);
          }

          // Clear draft ONLY after the order is durably saved in Neon.
          await stub.clearDraft();

          return {
            content: [
              {
                type: "text" as const,
                text: `Submitted draft ${draft.draftId} as order ${result.order.id} (total: ${result.order.totalAmount}). Draft cleared.`,
              },
            ],
            structuredContent: result.order,
          };
        } catch (err) {
          console.error("submit_draft error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(
            safeDbErrorMessage(
              err,
              "Failed to submit draft order. Your draft has been kept intact so you can retry."
            )
          );
        }
      }
    );

    // -----------------------------------------------------------------------
    // Step 12: Background bulk order imports via Cloudflare Queues
    // -----------------------------------------------------------------------

    server.registerTool(
      "bulk_import_orders",
      {
        title: "Bulk Import Orders (Background Queue)",
        description:
          `Queue a CSV of sales orders for background processing and return an importId immediately. Required header: customerId,productId,quantity,orderDate. Max ${CSV_MAX_BYTES / 1024} KB and ${CSV_MAX_ROWS} rows per call. Subject to the ${RATE_LIMIT_MAX_WRITES} writes/min per-user limit.`,
        inputSchema: z.object({
          csv: z.string().min(1).max(CSV_MAX_BYTES),
        }),
        outputSchema: z.object({
          importId: z.string(),
          status: z.string(),
          totalRows: z.number().int().nonnegative(),
          batchesQueued: z.number().int().nonnegative(),
          nextStep: z.string(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ csv }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        const parsed = parseAndValidateOrderCsv(csv);
        if (!parsed.ok) return errorToolResult(parsed.error);

        if (!env.ORDER_IMPORTS_QUEUE) {
          return errorToolResult("ORDER_IMPORTS_QUEUE binding is not configured.");
        }

        const importId = `imp-${crypto.randomUUID()}`;
        const batches = chunkRows(parsed.rows, IMPORT_BATCH_SIZE);
        const envelope = createTenantEnvelope(ctx);

        try {
          await forTenant(env, ctx, async (client) => {
            await client.query(
              `INSERT INTO imports (org_id, id, started_by, status, total_rows)
               VALUES ($1, $2, $3, 'queued', $4)`,
              [ctx.orgId, importId, ctx.userId, parsed.rows.length]
            );
          });

          const messages: MessageSendRequest<OrderImportMessage>[] = batches.map(
            (rows, batchIndex) => ({
              body: {
                envelope,
                importId,
                batchIndex,
                totalBatches: batches.length,
                rows,
              },
            })
          );
          await env.ORDER_IMPORTS_QUEUE.sendBatch(messages);

          const nextStep = `Call get_import_status with importId "${importId}" to check progress and any failed rows.`;
          return {
            content: [
              {
                type: "text" as const,
                text: `Queued import ${importId}: ${parsed.rows.length} row(s) across ${batches.length} batch(es). ${nextStep}`,
              },
            ],
            structuredContent: {
              importId,
              status: "queued",
              totalRows: parsed.rows.length,
              batchesQueued: batches.length,
              nextStep,
            },
          };
        } catch (err) {
          console.error(
            "bulk_import_orders error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to queue bulk import."));
        }
      }
    );

    server.registerTool(
      "get_import_status",
      {
        title: "Get Bulk Import Status",
        description:
          "Check progress, rows imported, and failed/refused row reasons for one of your company's bulk order imports. Returns concise summarized failures if there are many.",
        inputSchema: z.object({
          importId: z.string().trim().min(1).max(128),
        }),
        outputSchema: z.object({
          importId: z.string(),
          status: z.string(),
          finished: z.boolean(),
          totalRows: z.number().int().nonnegative(),
          processedRows: z.number().int().nonnegative(),
          failedRows: z.number().int().nonnegative(),
          errorSummary: z.string().nullable(),
          sampleFailures: z.array(
            z.object({
              rowNumber: z.number().int().positive(),
              status: z.string(),
              reason: z.string(),
            })
          ),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ importId }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        try {
          const data = await forTenant(env, ctx, async (client) => {
            const impRes = await client.query<{
              id: string;
              status: string;
              total_rows: number;
              processed_rows: number;
              failed_rows: number;
              error_summary: string | null;
            }>(
              `SELECT id, status, total_rows, processed_rows, failed_rows, error_summary
               FROM imports
               WHERE org_id = $1 AND id = $2 AND started_by = $3
               LIMIT 1`,
              [ctx.orgId, importId, ctx.userId]
            );
            const imp = impRes.rows[0];
            if (!imp) return null;

            const failRes = await client.query<{
              row_number: number;
              status: string;
              reason: string | null;
            }>(
              `SELECT row_number, status, reason
               FROM import_row_results
               WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
               ORDER BY row_number ASC
               LIMIT 10`,
              [ctx.orgId, importId]
            );

            return { imp, failures: failRes.rows };
          });

          if (!data) return errorToolResult("Import not found.");

          const finished = ["completed", "completed_with_errors", "refused", "failed"].includes(
            data.imp.status
          );
          const sampleFailures = data.failures.map((f) => ({
            rowNumber: f.row_number,
            status: f.status,
            reason: f.reason ?? "Unknown error",
          }));

          const lines = [
            `Import ${data.imp.id}: ${data.imp.status} (${finished ? "finished" : "in progress"})`,
            `Rows: ${data.imp.processed_rows} imported, ${data.imp.failed_rows} failed/refused out of ${data.imp.total_rows}`,
          ];
          if (data.imp.error_summary) lines.push(`Summary: ${data.imp.error_summary}`);
          if (sampleFailures.length > 0) {
            lines.push(
              `Sample failures (${sampleFailures.length}${data.imp.failed_rows > sampleFailures.length ? ` of ${data.imp.failed_rows}` : ""}):`
            );
            for (const f of sampleFailures) {
              lines.push(`- Row ${f.rowNumber} [${f.status}]: ${f.reason}`);
            }
          }

          return {
            content: [{ type: "text" as const, text: lines.join("\n") }],
            structuredContent: {
              importId: data.imp.id,
              status: data.imp.status,
              finished,
              totalRows: Number(data.imp.total_rows),
              processedRows: Number(data.imp.processed_rows),
              failedRows: Number(data.imp.failed_rows),
              errorSummary: data.imp.error_summary,
              sampleFailures,
            },
          };
        } catch (err) {
          console.error(
            "get_import_status error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to retrieve import status."));
        }
      }
    );

    // -----------------------------------------------------------------------
    // Step 13: Durable sales reports via Cloudflare Workflows
    // -----------------------------------------------------------------------

    server.registerTool(
      "start_sales_report",
      {
        title: "Start Annual Sales Report (Workflow)",
        description:
          `Start a durable multi-step annual sales report Workflow for your company and return its runId immediately. The Workflow summarizes orders, saves the report to Neon, and pauses until an admin calls approve_report. Subject to the ${RATE_LIMIT_MAX_WRITES} writes/min per-user limit.`,
        inputSchema: z.object({
          year: z.number().int().min(2000).max(2100).optional(),
        }),
        outputSchema: z.object({
          runId: z.string(),
          year: z.number().int(),
          status: z.string(),
          nextStep: z.string(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ year }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (!env.SALES_REPORT_WORKFLOW) {
          return errorToolResult("SALES_REPORT_WORKFLOW binding is not configured.");
        }

        const reportYear = year ?? new Date().getUTCFullYear();
        const runId = `rpt-${crypto.randomUUID()}`;
        const envelope = createTenantEnvelope(ctx);

        try {
          await forTenant(env, ctx, async (client) => {
            await client.query(
              `INSERT INTO sales_reports (org_id, run_id, started_by, report_year, status, current_step)
               VALUES ($1, $2, $3, $4, 'running', 'queued')`,
              [ctx.orgId, runId, ctx.userId, reportYear]
            );
          });

          await env.SALES_REPORT_WORKFLOW.create({
            id: runId,
            params: { envelope, runId, year: reportYear },
          });

          const nextStep = `Call get_report_status with runId "${runId}" to check progress and see the summary once awaiting_approval.`;
          return {
            content: [
              {
                type: "text" as const,
                text: `Started sales report Workflow ${runId} for year ${reportYear}. ${nextStep}`,
              },
            ],
            structuredContent: {
              runId,
              year: reportYear,
              status: "running",
              nextStep,
            },
          };
        } catch (err) {
          console.error(
            "start_sales_report error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to start sales report Workflow."));
        }
      }
    );

    server.registerTool(
      "get_report_status",
      {
        title: "Get Sales Report Status",
        description:
          "Check the status, current durable step, any error reason, and compact summary for a sales report Workflow run belonging to your company.",
        inputSchema: z.object({
          runId: z.string().trim().min(1).max(128),
        }),
        outputSchema: z.object({
          runId: z.string(),
          year: z.number().int(),
          status: z.string(),
          currentStep: z.string(),
          totalOrders: z.number().int().nonnegative(),
          totalRevenue: z.number().nonnegative(),
          errorReason: z.string().nullable(),
          summary: z.record(z.string(), z.unknown()).nullable(),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ runId }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        try {
          const row = await forTenant(env, ctx, async (client) => {
            const res = await client.query<{
              run_id: string;
              report_year: number;
              status: string;
              current_step: string;
              total_orders: number;
              total_revenue: number;
              error_reason: string | null;
              summary_json: Record<string, unknown> | null;
            }>(
              `SELECT run_id, report_year, status, current_step, total_orders,
                      total_revenue::float8 AS total_revenue, error_reason, summary_json
               FROM sales_reports
               WHERE org_id = $1 AND run_id = $2
               LIMIT 1`,
              [ctx.orgId, runId]
            );
            return res.rows[0] ?? null;
          });

          if (!row) return errorToolResult("Report run not found.");

          const lines = [
            `Report ${row.run_id} (${row.report_year}): ${row.status} [step: ${row.current_step}]`,
            `Totals: ${row.total_orders} order(s), revenue ${row.total_revenue}`,
          ];
          if (row.error_reason) lines.push(`Reason: ${row.error_reason}`);
          if (row.status === "awaiting_approval") {
            lines.push(`Next: An admin can call approve_report with runId "${row.run_id}" to publish.`);
          }

          return {
            content: [{ type: "text" as const, text: lines.join("\n") }],
            structuredContent: {
              runId: row.run_id,
              year: Number(row.report_year),
              status: row.status,
              currentStep: row.current_step,
              totalOrders: Number(row.total_orders),
              totalRevenue: Number(row.total_revenue),
              errorReason: row.error_reason,
              summary: row.summary_json,
            },
          };
        } catch (err) {
          console.error(
            "get_report_status error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to read report status."));
        }
      }
    );

    server.registerTool(
      "approve_report",
      {
        title: "Approve Sales Report (Admin)",
        description:
          `Send the approval event to resume a waiting sales report Workflow run and publish it. Admin only. Authority is re-checked again right before publishing. Subject to the ${RATE_LIMIT_MAX_WRITES} writes/min per-user limit.`,
        inputSchema: z.object({
          runId: z.string().trim().min(1).max(128),
          approved: z.boolean().default(true),
          note: z.string().trim().max(250).optional(),
        }),
        outputSchema: z.object({
          runId: z.string(),
          eventSent: z.boolean(),
          approved: z.boolean(),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ runId, approved, note }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        if (!isTenantAdmin(ctx)) {
          return errorToolResult(
            `403 Forbidden: role "${ctx.role}" cannot approve reports. Admin role required.`
          );
        }

        const limited = await enforceWriteRateLimit(env, ctx);
        if (limited) return limited;

        if (!env.SALES_REPORT_WORKFLOW) {
          return errorToolResult("SALES_REPORT_WORKFLOW binding is not configured.");
        }

        try {
          const exists = await forTenant(env, ctx, async (client) => {
            const res = await client.query(
              `SELECT status FROM sales_reports WHERE org_id = $1 AND run_id = $2 LIMIT 1`,
              [ctx.orgId, runId]
            );
            return res.rows[0] ?? null;
          });
          if (!exists) return errorToolResult("Report run not found.");

          const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
          const payload: ReportApprovalEvent = {
            approverUserId: ctx.userId,
            orgId: ctx.orgId,
            approved,
            note,
          };
          await instance.sendEvent({
            type: REPORT_APPROVAL_EVENT_TYPE,
            payload,
          });

          return {
            content: [
              {
                type: "text" as const,
                text: `Sent ${approved ? "approval" : "rejection"} event to report ${runId}. Call get_report_status shortly to confirm final status.`,
              },
            ],
            structuredContent: {
              runId,
              eventSent: true,
              approved,
            },
          };
        } catch (err) {
          console.error(
            "approve_report error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to send approval event."));
        }
      }
    );

    server.registerTool(
      "answer_business_question",
      {
        title: "Answer Business Question",
        description: "Answer one of ten pre-reviewed parameterized sales queries scoped to your signed-in company.",
        inputSchema: z.object({ question: z.enum(businessQuestions) }),
        outputSchema: z.object({ question: z.enum(businessQuestions), rowCount: z.number().int().nonnegative(), rows: z.array(z.record(z.string(), z.unknown())) }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ question }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        try {
          const result = await forTenant(env, ctx, (client) => client.query(BUSINESS_QUESTION_SQL[question], [ctx.orgId]));
          return {
            content: [{ type: "text" as const, text: `${question} (${result.rows.length} rows):\n${formatRows(result.rows)}` }],
            structuredContent: { question, rowCount: result.rows.length, rows: result.rows },
          };
        } catch (err) {
          console.error("answer_business_question error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to answer business question."));
        }
      }
    );

    server.registerTool(
      "compare_designs",
      {
        title: "Compare Flat vs Normalized Design",
        description: "Run one sales question against both staging.flat_sales and the normalized 3NF tables to expose anomalies.",
        inputSchema: z.object({ question: z.enum(compareQuestions) }),
        outputSchema: z.object({ question: z.enum(compareQuestions), flatResult: z.array(z.record(z.string(), z.unknown())), normalizedResult: z.array(z.record(z.string(), z.unknown())), anomalies: z.array(z.string()) }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async ({ question }) => {
        const store = getStore();
        if (!store) return unavailableResult();
        const { env, ctx } = store;

        try {
          const { flatRows, normRows, anomalies } = await forTenant(env, ctx, async (client) => {
            const flatRes = await client.query(FLAT_COMPARE_SQL[question], [ctx.orgId]);
            const normRes = await client.query(BUSINESS_QUESTION_SQL[question], [ctx.orgId]);
            const found: string[] = [];
            const cityDrift = await client.query(
              `SELECT customer_name, ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities FROM staging.flat_sales WHERE org_id = $1 AND customer_city IS NOT NULL GROUP BY customer_name HAVING COUNT(DISTINCT customer_city) > 1`,
              [ctx.orgId]
            );
            for (const r of cityDrift.rows) found.push(`Update anomaly: "${r.customer_name}" has conflicting cities (${r.cities.join(", ")}).`);
            const multiProd = await client.query(
              `SELECT product_name, to_char(order_date, 'YYYY-MM-DD') AS order_date FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%,%'`,
              [ctx.orgId]
            );
            for (const r of multiProd.rows) found.push(`1NF violation: "${r.product_name}" packed in one cell on ${r.order_date}.`);
            return { flatRows: flatRes.rows, normRows: normRes.rows, anomalies: found };
          });
          return {
            content: [{ type: "text" as const, text: `Comparison for ${question}\nAnomalies:\n${anomalies.join("\n") || "None"}` }],
            structuredContent: { question, flatResult: flatRows, normalizedResult: normRows, anomalies },
          };
        } catch (err) {
          console.error("compare_designs error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to compare schema designs."));
        }
      }
    );

    return server;
  },
  { route: "/mcp" }
);

function corsHeadersForDiscovery(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    "Access-Control-Max-Age": "86400",
  };
}

function withCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeadersForDiscovery())) {
    if (!headers.has(key)) headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function jsonRpcErrorResponse(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeadersForDiscovery() },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const requestOrigin = url.origin;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeadersForDiscovery() });
    }
    if (url.pathname === "/login" && request.method === "GET") {
      return renderLoginPage();
    }
    if (url.pathname === "/consent" && request.method === "GET") {
      return renderConsentPage(url.searchParams);
    }

    const auth = createAuth(env, requestOrigin);

    if (url.pathname === "/invitations/accept" && request.method === "GET") {
      return renderInviteAcceptPage();
    }
    if (url.pathname === "/invitations/accept" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user) {
        return renderInviteAcceptPage("Please sign in at /login first before accepting an invitation.");
      }
      const form = await request.formData();
      const invitationId = String(form.get("invitationId") ?? "").trim();
      if (!invitationId) return renderInviteAcceptPage("Invitation ID is required.");

      const invite = await env.AUTH_DB.prepare(
        `SELECT id, organizationId, email, role, status, expiresAt FROM invitation WHERE id = ? LIMIT 1`
      )
        .bind(invitationId)
        .first<{ id: string; organizationId: string; email: string; role: string; status: string; expiresAt: string }>();

      if (!invite || invite.status !== "pending") {
        return renderInviteAcceptPage("Invitation not found or already used.");
      }
      if (new Date(invite.expiresAt).getTime() < Date.now()) {
        return renderInviteAcceptPage("Invitation has expired.");
      }
      // Since the server sends no email, strictly match the signed-in user's verified email.
      if (invite.email.toLowerCase() !== session.user.email.toLowerCase()) {
        return renderInviteAcceptPage("This invitation was issued for a different email address.");
      }

      const now = new Date().toISOString();
      await env.AUTH_DB.batch([
        env.AUTH_DB.prepare(
          `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
        ).bind(crypto.randomUUID(), invite.organizationId, session.user.id, invite.role, now),
        env.AUTH_DB.prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?`).bind(invite.id),
      ]);
      return renderInviteAcceptPage("Invitation accepted! Reconnect your MCP client to use the new company.");
    }

    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      const authResponse = await auth.handler(request);
      return url.pathname.startsWith("/.well-known/") ? withCorsHeaders(authResponse) : authResponse;
    }

    if (url.pathname === "/mcp") {
      const mcpResource = `${requestOrigin}/mcp`;
      const protectedMcp = requireMcpAuth(
        auth,
        async (verifiedReq, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
          const tenantCtx = await resolveTenantContext({ env, userId, orgId });
          if (!tenantCtx) {
            return jsonRpcErrorResponse(
              403,
              -32003,
              "Forbidden: caller is not an active member of the token's organization."
            );
          }

          return requestStorage.run({ env, ctx: tenantCtx }, () => handler(verifiedReq, env, ctx));
        },
        { resource: mcpResource }
      );
      return withCorsHeaders(await protectedMcp(request));
    }

    return new Response("Not Found", { status: 404 });
  },

  async queue(batch: MessageBatch<OrderImportMessage>, env: Env): Promise<void> {
    await handleOrderImportQueue(batch, env);
  },
} satisfies ExportedHandler<Env, OrderImportMessage>;
