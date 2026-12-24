import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth, getUserMembership } from "./auth";
import { type Env, forTenant, safeDbErrorMessage } from "./db";
import { renderConsentPage, renderLoginPage } from "./pages";

export type { Env };

type RequestAuthContext = {
  env: Env;
  userId: string;
  orgId: string;
  role: string;
};

const requestStorage = new AsyncLocalStorage<RequestAuthContext>();

function getRequestContext(): RequestAuthContext | undefined {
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
    "Authenticated request context is not available right now. Try again."
  );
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

const answerBusinessQuestionOutputSchema = z.object({
  question: z.enum(businessQuestions),
  rowCount: z.number().int().nonnegative(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

const compareDesignsOutputSchema = z.object({
  question: z.enum(compareQuestions),
  flatResult: z.array(z.record(z.string(), z.unknown())),
  normalizedResult: z.array(z.record(z.string(), z.unknown())),
  anomalies: z.array(z.string()),
});

const listOrdersOutputSchema = z.object({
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
});

const getOrderOutputSchema = z.object({
  id: z.string(),
  orderDate: z.string(),
  customerId: z.string(),
  customerName: z.string(),
  customerCity: z.string(),
  status: z.string(),
  totalAmount: z.number().nonnegative(),
  items: z.array(
    z.object({
      id: z.string(),
      productId: z.string(),
      productName: z.string(),
      quantity: z.number().int().positive(),
      unitPrice: z.number().positive(),
      lineTotal: z.number().positive(),
    })
  ),
});

const getSalesSummaryOutputSchema = z.object({
  groupBy: z.enum(["month", "product", "customer"]),
  totalOrders: z.number().int().nonnegative(),
  totalRevenue: z.number().nonnegative(),
  groups: z.array(z.record(z.string(), z.unknown())),
});

const createOrderOutputSchema = z.object({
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
});

const BUSINESS_QUESTION_SQL: Record<BusinessQuestion, string> = {
  monthly_revenue: `
    SELECT
      to_char(order_date, 'YYYY-MM') AS month,
      COUNT(*)::int AS orders,
      SUM(total_amount)::float8 AS revenue
    FROM orders
    WHERE org_id = $1
    GROUP BY to_char(order_date, 'YYYY-MM')
    ORDER BY month
  `,
  top_products: `
    SELECT
      p.name AS product,
      SUM(oi.quantity)::int AS units_sold,
      SUM(oi.total_price)::float8 AS revenue
    FROM order_items oi
    JOIN products p
      ON p.org_id = oi.org_id
     AND p.id = oi.product_id
    WHERE oi.org_id = $1
    GROUP BY p.name
    ORDER BY revenue DESC, p.name ASC
    LIMIT 10
  `,
  best_customers: `
    SELECT
      c.name AS customer,
      c.city AS city,
      COUNT(DISTINCT o.id)::int AS order_count,
      SUM(o.total_amount)::float8 AS total_spent
    FROM orders o
    JOIN customers c
      ON c.org_id = o.org_id
     AND c.id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.id, c.name, c.city
    ORDER BY total_spent DESC, c.name ASC
    LIMIT 10
  `,
  products_by_category: `
    SELECT
      cat.name AS category,
      COUNT(DISTINCT p.id)::int AS product_count,
      SUM(oi.quantity)::int AS units_sold,
      SUM(oi.total_price)::float8 AS revenue
    FROM order_items oi
    JOIN products p
      ON p.org_id = oi.org_id
     AND p.id = oi.product_id
    JOIN categories cat
      ON cat.org_id = p.org_id
     AND cat.id = p.category_id
    WHERE oi.org_id = $1
    GROUP BY cat.name
    ORDER BY revenue DESC, cat.name ASC
  `,
  orders_last_month: `
    SELECT
      o.id AS order_id,
      to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
      c.name AS customer,
      c.city AS city,
      o.total_amount::float8 AS total_amount
    FROM orders o
    JOIN customers c
      ON c.org_id = o.org_id
     AND c.id = o.customer_id
    WHERE o.org_id = $1
      AND o.order_date >= date_trunc(
        'month',
        (SELECT MAX(order_date) FROM orders WHERE org_id = $1)
      )::date
    ORDER BY o.order_date DESC, o.total_amount DESC
    LIMIT 20
  `,
  sales_by_region: `
    SELECT
      c.city AS region,
      COUNT(DISTINCT o.id)::int AS orders,
      COUNT(DISTINCT c.id)::int AS customers,
      SUM(o.total_amount)::float8 AS revenue
    FROM orders o
    JOIN customers c
      ON c.org_id = o.org_id
     AND c.id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.city
    ORDER BY revenue DESC, c.city ASC
  `,
  repeated_customers: `
    SELECT
      c.name AS customer,
      c.city AS city,
      COUNT(DISTINCT o.id)::int AS order_count,
      SUM(o.total_amount)::float8 AS total_spent,
      to_char(MAX(o.order_date), 'YYYY-MM-DD') AS last_order
    FROM orders o
    JOIN customers c
      ON c.org_id = o.org_id
     AND c.id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY c.id, c.name, c.city
    HAVING COUNT(DISTINCT o.id) > 1
    ORDER BY order_count DESC, total_spent DESC
  `,
  average_order_value: `
    SELECT
      COUNT(*)::int AS total_orders,
      ROUND(AVG(total_amount), 2)::float8 AS average_order_value,
      MIN(total_amount)::float8 AS min_order_value,
      MAX(total_amount)::float8 AS max_order_value,
      SUM(total_amount)::float8 AS total_revenue
    FROM orders
    WHERE org_id = $1
  `,
  price_history_vs_catalog: `
    SELECT
      p.name AS product,
      p.current_price::float8 AS catalog_price,
      MIN(oi.unit_price)::float8 AS min_sold_price,
      MAX(oi.unit_price)::float8 AS max_sold_price,
      COUNT(DISTINCT oi.unit_price)::int AS distinct_sale_prices
    FROM order_items oi
    JOIN products p
      ON p.org_id = oi.org_id
     AND p.id = oi.product_id
    WHERE oi.org_id = $1
    GROUP BY p.id, p.name, p.current_price
    ORDER BY distinct_sale_prices DESC, p.name ASC
  `,
  quarterly_revenue: `
    SELECT
      to_char(order_date, 'YYYY-"Q"Q') AS quarter,
      COUNT(*)::int AS orders,
      SUM(total_amount)::float8 AS revenue
    FROM orders
    WHERE org_id = $1
    GROUP BY to_char(order_date, 'YYYY-"Q"Q')
    ORDER BY quarter
  `,
};

const FLAT_COMPARE_SQL: Record<CompareQuestion, string> = {
  monthly_revenue: `
    SELECT
      to_char(order_date, 'YYYY-MM') AS month,
      COUNT(*)::int AS row_count,
      SUM(quantity * unit_price)::float8 AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY to_char(order_date, 'YYYY-MM')
    ORDER BY month
  `,
  top_products: `
    SELECT
      product_name AS product,
      SUM(quantity)::int AS units_sold,
      SUM(quantity * unit_price)::float8 AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY product_name
    ORDER BY revenue DESC, product_name ASC
    LIMIT 10
  `,
  best_customers: `
    SELECT
      customer_name AS customer,
      STRING_AGG(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities_in_rows,
      COUNT(*)::int AS order_lines,
      SUM(quantity * unit_price)::float8 AS total_spent
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_name
    ORDER BY total_spent DESC, customer_name ASC
    LIMIT 10
  `,
  sales_by_region: `
    SELECT
      customer_city AS region,
      COUNT(*)::int AS order_lines,
      COUNT(DISTINCT customer_name)::int AS distinct_customer_names,
      SUM(quantity * unit_price)::float8 AS revenue
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY customer_city
    ORDER BY revenue DESC, customer_city ASC
  `,
};

const NORMALIZED_COMPARE_SQL: Record<CompareQuestion, string> = {
  monthly_revenue: BUSINESS_QUESTION_SQL.monthly_revenue,
  top_products: BUSINESS_QUESTION_SQL.top_products,
  best_customers: BUSINESS_QUESTION_SQL.best_customers,
  sales_by_region: BUSINESS_QUESTION_SQL.sales_by_region,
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

export const handler = createMcpHandler(
  () => {
    const server = new McpServer({
      name: "learn-mcp-step-06",
      version: "1.0.0",
    });

    server.registerTool(
      "describe_schema",
      {
        title: "Describe Sales Database Schema",
        description:
          "Inspect the normalized 3NF sales tables (customers, categories, products, orders, order_items), including column types, NOT NULL rules, composite primary keys, and foreign keys. Call this first to learn valid customerId and productId targets before calling create_order.",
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
        const ctx = getRequestContext();
        if (!ctx) return unavailableResult();

        const schemaQuery = `
          SELECT
            t.table_name,
            c.column_name,
            c.data_type,
            (c.is_nullable = 'NO') AS not_null,
            BOOL_OR(pk.column_name IS NOT NULL) AS is_primary_key,
            NULLIF(STRING_AGG(DISTINCT fk.foreign_ref, ', '), '') AS foreign_key
          FROM information_schema.tables t
          JOIN information_schema.columns c
            ON c.table_schema = t.table_schema
           AND c.table_name = t.table_name
          LEFT JOIN (
            SELECT ku.table_schema, ku.table_name, ku.column_name
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage ku
              ON ku.constraint_schema = tc.constraint_schema
             AND ku.constraint_name = tc.constraint_name
            WHERE tc.constraint_type = 'PRIMARY KEY'
              AND tc.table_schema = 'public'
          ) pk
            ON pk.table_schema = t.table_schema
           AND pk.table_name = t.table_name
           AND pk.column_name = c.column_name
          LEFT JOIN (
            SELECT
              kcu.table_schema,
              kcu.table_name,
              kcu.column_name,
              ccu.table_name || '.' || ccu.column_name AS foreign_ref
            FROM information_schema.referential_constraints rc
            JOIN information_schema.key_column_usage kcu
              ON kcu.constraint_schema = rc.constraint_schema
             AND kcu.constraint_name = rc.constraint_name
            JOIN information_schema.key_column_usage ccu
              ON ccu.constraint_schema = rc.unique_constraint_schema
             AND ccu.constraint_name = rc.unique_constraint_name
             AND ccu.ordinal_position = kcu.position_in_unique_constraint
            WHERE kcu.table_schema = 'public'
          ) fk
            ON fk.table_schema = t.table_schema
           AND fk.table_name = t.table_name
           AND fk.column_name = c.column_name
          WHERE t.table_schema = 'public'
            AND t.table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
          GROUP BY t.table_name, c.column_name, c.data_type, c.is_nullable, c.ordinal_position
          ORDER BY t.table_name, c.ordinal_position
        `;

        try {
          const result = await forTenant(ctx, (client) =>
            client.query<{
              table_name: string;
              column_name: string;
              data_type: string;
              not_null: boolean;
              is_primary_key: boolean;
              foreign_key: string | null;
            }>(schemaQuery)
          );

          const tablesMap = new Map<
            string,
            Array<{
              name: string;
              type: string;
              primaryKey: boolean;
              foreignKey: string | null;
              notNull: boolean;
            }>
          >();

          for (const row of result.rows) {
            if (!tablesMap.has(row.table_name)) {
              tablesMap.set(row.table_name, []);
            }
            tablesMap.get(row.table_name)!.push({
              name: row.column_name,
              type: row.data_type,
              primaryKey: row.is_primary_key,
              foreignKey: row.foreign_key,
              notNull: row.not_null,
            });
          }

          const tables = Array.from(tablesMap.entries()).map(([name, columns]) => ({
            name,
            columns,
          }));

          const summary = tables
            .map(
              (t) =>
                `${t.name}: ${t.columns
                  .map(
                    (c) =>
                      `${c.name} (${c.type}${c.notNull ? " NOT NULL" : ""})${
                        c.primaryKey ? " [PK]" : ""
                      }${c.foreignKey ? ` -> ${c.foreignKey}` : ""}`
                  )
                  .join(", ")}`
            )
            .join("\n");

          return {
            content: [
              {
                type: "text" as const,
                text: summary || "No normalized tables found yet. Run `npm run migrate` first.",
              },
            ],
            structuredContent: { tables },
          };
        } catch (err) {
          console.error("describe_schema error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(safeDbErrorMessage(err, "Failed to inspect database schema."));
        }
      }
    );

    server.registerTool(
      "list_orders",
      {
        title: "List Orders (Filtered & Paginated)",
        description:
          "Page through your company's sales orders newest first with optional date range, customer name, product name, and status filters. Returns a bounded page plus nextCursor so results fit cleanly in context.",
        inputSchema: z.object({
          dateFrom: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Include orders on or after this YYYY-MM-DD date."),
          dateTo: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Include orders on or before this YYYY-MM-DD date."),
          customerName: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe("Case-insensitive substring match against customer name."),
          productName: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe("Filter orders containing a product matching this substring."),
          status: z
            .enum(["pending", "completed", "cancelled"])
            .optional()
            .describe("Optional order status filter."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .default(10)
            .optional()
            .describe("Page size (1-50, defaults to 10)."),
          cursor: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe("Pagination cursor returned by a previous list_orders call."),
        }),
        outputSchema: listOrdersOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ dateFrom, dateTo, customerName, productName, status, limit = 10, cursor }) => {
        const ctx = getRequestContext();
        if (!ctx) return unavailableResult();

        const decodedCursor = cursor ? decodeCursor(cursor) : null;
        if (cursor && !decodedCursor) {
          return errorToolResult("Invalid pagination cursor. Omit cursor to start from page 1.");
        }

        const params: unknown[] = [ctx.orgId];
        const whereClauses: string[] = ["o.org_id = $1"];

        if (dateFrom) {
          params.push(dateFrom);
          whereClauses.push(`o.order_date >= $${params.length}::date`);
        }
        if (dateTo) {
          params.push(dateTo);
          whereClauses.push(`o.order_date <= $${params.length}::date`);
        }
        if (customerName) {
          params.push(`%${customerName}%`);
          whereClauses.push(`c.name ILIKE $${params.length}`);
        }
        if (productName) {
          params.push(`%${productName}%`);
          const patternIdx = params.length;
          whereClauses.push(
            `EXISTS (
              SELECT 1
              FROM order_items oi_f
              JOIN products p_f
                ON p_f.org_id = oi_f.org_id
               AND p_f.id = oi_f.product_id
              WHERE oi_f.org_id = o.org_id
                AND oi_f.order_id = o.id
                AND p_f.name ILIKE $${patternIdx}
            )`
          );
        }
        if (status) {
          params.push(status);
          whereClauses.push(`o.status = $${params.length}`);
        }
        if (decodedCursor) {
          params.push(decodedCursor.orderDate, decodedCursor.id);
          const dateIdx = params.length - 1;
          const idIdx = params.length;
          whereClauses.push(
            `(o.order_date < $${dateIdx}::date OR (o.order_date = $${dateIdx}::date AND o.id < $${idIdx}))`
          );
        }

        params.push(limit + 1);
        const limitIdx = params.length;

        const sql = `
          SELECT
            o.id,
            to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
            o.customer_id,
            c.name AS customer_name,
            c.city AS city,
            o.status,
            COUNT(oi.id)::int AS item_count,
            o.total_amount::float8 AS total_amount
          FROM orders o
          JOIN customers c
            ON c.org_id = o.org_id
           AND c.id = o.customer_id
          LEFT JOIN order_items oi
            ON oi.org_id = o.org_id
           AND oi.order_id = o.id
          WHERE ${whereClauses.join(" AND ")}
          GROUP BY o.id, o.order_date, o.customer_id, c.name, c.city, o.status, o.total_amount
          ORDER BY o.order_date DESC, o.id DESC
          LIMIT $${limitIdx}
        `;

        try {
          const result = await forTenant(ctx, (client) =>
            client.query<{
              id: string;
              order_date: string;
              customer_id: string;
              customer_name: string;
              city: string;
              status: string;
              item_count: number;
              total_amount: number;
            }>(sql, params)
          );

          const hasMore = result.rows.length > limit;
          const pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;
          const last = pageRows[pageRows.length - 1];
          const nextCursor = hasMore && last ? encodeCursor(last.order_date, last.id) : null;

          const orders = pageRows.map((r) => ({
            id: r.id,
            orderDate: r.order_date,
            customerId: r.customer_id,
            customerName: r.customer_name,
            city: r.city,
            status: r.status,
            itemCount: r.item_count,
            totalAmount: Number(r.total_amount),
          }));

          const totalRevenueOnPage = Number(
            orders.reduce((sum, o) => sum + o.totalAmount, 0).toFixed(2)
          );

          const lines = orders.length
            ? orders
                .map(
                  (o) =>
                    `- ${o.id} | ${o.orderDate} | ${o.customerName} (customerId: ${o.customerId}, ${o.city}) | ${o.itemCount} items | ${o.totalAmount} | ${o.status}`
                )
                .join("\n") +
              (nextCursor ? `\nNext cursor: ${nextCursor}` : "\n(End of results)")
            : "No matching orders found.";

          return {
            content: [{ type: "text" as const, text: lines }],
            structuredContent: {
              count: orders.length,
              totalRevenueOnPage,
              nextCursor,
              orders,
            },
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
        description:
          "Read one sales order and its line items by order id within your company workspace.",
        inputSchema: z.object({
          orderId: z.string().trim().min(1).max(128).describe("The order id to read."),
        }),
        outputSchema: getOrderOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ orderId }) => {
        const ctx = getRequestContext();
        if (!ctx) return unavailableResult();

        try {
          const data = await forTenant(ctx, async (client) => {
            const headerRes = await client.query<{
              id: string;
              order_date: string;
              customer_id: string;
              customer_name: string;
              customer_city: string;
              status: string;
              total_amount: number;
            }>(
              `
              SELECT
                o.id,
                to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
                o.customer_id,
                c.name AS customer_name,
                c.city AS customer_city,
                o.status,
                o.total_amount::float8 AS total_amount
              FROM orders o
              JOIN customers c
                ON c.org_id = o.org_id
               AND c.id = o.customer_id
              WHERE o.org_id = $1
                AND o.id = $2
              LIMIT 1
              `,
              [ctx.orgId, orderId]
            );

            if (headerRes.rows.length === 0) return null;
            const header = headerRes.rows[0];

            const itemsRes = await client.query<{
              id: string;
              product_id: string;
              product_name: string;
              quantity: number;
              unit_price: number;
              line_total: number;
            }>(
              `
              SELECT
                oi.id,
                oi.product_id,
                p.name AS product_name,
                oi.quantity::int AS quantity,
                oi.unit_price::float8 AS unit_price,
                oi.total_price::float8 AS line_total
              FROM order_items oi
              JOIN products p
                ON p.org_id = oi.org_id
               AND p.id = oi.product_id
              WHERE oi.org_id = $1
                AND oi.order_id = $2
              ORDER BY p.name ASC
              `,
              [ctx.orgId, orderId]
            );

            return {
              id: header.id,
              orderDate: header.order_date,
              customerId: header.customer_id,
              customerName: header.customer_name,
              customerCity: header.customer_city,
              status: header.status,
              totalAmount: Number(header.total_amount),
              items: itemsRes.rows.map((i) => ({
                id: i.id,
                productId: i.product_id,
                productName: i.product_name,
                quantity: i.quantity,
                unitPrice: Number(i.unit_price),
                lineTotal: Number(i.line_total),
              })),
            };
          });

          // Lesson 19.10: Identical "Order not found." message whether missing or in another company.
          if (!data) {
            return errorToolResult("Order not found.");
          }

          const lines = [
            `Order ${data.id} (${data.orderDate}) — ${data.customerName} (customerId: ${data.customerId}, ${data.customerCity}) [${data.status}]`,
            ...data.items.map(
              (i) => `- ${i.productName} (productId: ${i.productId}): ${i.quantity} x ${i.unitPrice} = ${i.lineTotal}`
            ),
            `Total: ${data.totalAmount}`,
          ].join("\n");

          return {
            content: [{ type: "text" as const, text: lines }],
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
        title: "Get Sales Summary",
        description:
          "Return compact sales totals grouped by month, product, or customer for your company, optionally filtered by date range.",
        inputSchema: z.object({
          groupBy: z
            .enum(["month", "product", "customer"])
            .describe("Dimension to aggregate revenue and order totals by."),
          dateFrom: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Optional start date (YYYY-MM-DD)."),
          dateTo: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Optional end date (YYYY-MM-DD)."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .default(20)
            .optional()
            .describe("Maximum groups to return (1-50, defaults to 20)."),
        }),
        outputSchema: getSalesSummaryOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ groupBy, dateFrom, dateTo, limit = 20 }) => {
        const ctx = getRequestContext();
        if (!ctx) return unavailableResult();

        const params: unknown[] = [ctx.orgId];
        const dateFilters: string[] = [];
        if (dateFrom) {
          params.push(dateFrom);
          dateFilters.push(`o.order_date >= $${params.length}::date`);
        }
        if (dateTo) {
          params.push(dateTo);
          dateFilters.push(`o.order_date <= $${params.length}::date`);
        }
        const extraWhere = dateFilters.length ? `AND ${dateFilters.join(" AND ")}` : "";

        params.push(limit);
        const limitIdx = params.length;

        const groupSql: Record<"month" | "product" | "customer", string> = {
          month: `
            SELECT
              to_char(o.order_date, 'YYYY-MM') AS month,
              COUNT(*)::int AS orders,
              SUM(o.total_amount)::float8 AS revenue
            FROM orders o
            WHERE o.org_id = $1 ${extraWhere}
            GROUP BY to_char(o.order_date, 'YYYY-MM')
            ORDER BY month ASC
            LIMIT $${limitIdx}
          `,
          product: `
            SELECT
              p.name AS product,
              SUM(oi.quantity)::int AS units_sold,
              COUNT(DISTINCT o.id)::int AS orders,
              SUM(oi.total_price)::float8 AS revenue
            FROM order_items oi
            JOIN orders o
              ON o.org_id = oi.org_id
             AND o.id = oi.order_id
            JOIN products p
              ON p.org_id = oi.org_id
             AND p.id = oi.product_id
            WHERE oi.org_id = $1 ${extraWhere}
            GROUP BY p.id, p.name
            ORDER BY revenue DESC, p.name ASC
            LIMIT $${limitIdx}
          `,
          customer: `
            SELECT
              c.name AS customer,
              c.city AS city,
              COUNT(DISTINCT o.id)::int AS orders,
              SUM(o.total_amount)::float8 AS revenue
            FROM orders o
            JOIN customers c
              ON c.org_id = o.org_id
             AND c.id = o.customer_id
            WHERE o.org_id = $1 ${extraWhere}
            GROUP BY c.id, c.name, c.city
            ORDER BY revenue DESC, c.name ASC
            LIMIT $${limitIdx}
          `,
        };

        const overallParams: unknown[] = [ctx.orgId];
        const overallFilters: string[] = [];
        if (dateFrom) {
          overallParams.push(dateFrom);
          overallFilters.push(`o.order_date >= $${overallParams.length}::date`);
        }
        if (dateTo) {
          overallParams.push(dateTo);
          overallFilters.push(`o.order_date <= $${overallParams.length}::date`);
        }
        const overallSql = `
          SELECT
            COUNT(*)::int AS total_orders,
            COALESCE(SUM(o.total_amount), 0)::float8 AS total_revenue
          FROM orders o
          WHERE o.org_id = $1 ${overallFilters.length ? `AND ${overallFilters.join(" AND ")}` : ""}
        `;

        try {
          const { groups, totals } = await forTenant(ctx, async (client) => {
            const gRes = await client.query<Record<string, unknown>>(groupSql[groupBy], params);
            const tRes = await client.query<{ total_orders: number; total_revenue: number }>(
              overallSql,
              overallParams
            );
            return {
              groups: gRes.rows,
              totals: tRes.rows[0] ?? { total_orders: 0, total_revenue: 0 },
            };
          });

          const text = [
            `Sales summary by ${groupBy} (${totals.total_orders} orders, total revenue ${totals.total_revenue}):`,
            formatRows(groups),
          ].join("\n");

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              groupBy,
              totalOrders: totals.total_orders,
              totalRevenue: Number(totals.total_revenue),
              groups,
            },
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
        title: "Create Sales Order",
        description:
          "Record a new sales order and its line items inside a single atomic transaction for the signed-in company. Looks up customerId and each productId in your company and freezes products.current_price into order_items.unit_price.",
        inputSchema: z.object({
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(128)
            .describe("ID of an existing customer in your company (or use list_orders to discover customerId values)."),
          orderDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
            .optional()
            .describe("Optional order date (YYYY-MM-DD). Defaults to today."),
          items: z
            .array(
              z.object({
                productId: z.string().trim().min(1).max(128).describe("Product ID in your company catalog."),
                quantity: z.number().int().min(1).max(10000).describe("Positive integer quantity."),
              })
            )
            .min(1)
            .max(50)
            .describe("Line items for this order (each productId at most once)."),
        }),
        outputSchema: createOrderOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ customerId, orderDate, items }) => {
        const ctx = getRequestContext();
        if (!ctx) return unavailableResult();

        const seenProducts = new Set<string>();
        for (const item of items) {
          if (seenProducts.has(item.productId)) {
            return errorToolResult(
              `Duplicate productId "${item.productId}" in items; combine quantities into one line item.`
            );
          }
          seenProducts.add(item.productId);
        }

        const effectiveDate = orderDate ?? new Date().toISOString().slice(0, 10);
        const orderId = `order-${crypto.randomUUID()}`;

        try {
          const created = await forTenant(ctx, async (client) => {
            const custRes = await client.query<{ id: string; name: string }>(
              `SELECT id, name FROM customers WHERE org_id = $1 AND id = $2 LIMIT 1`,
              [ctx.orgId, customerId]
            );
            if (custRes.rows.length === 0) {
              return { error: "Customer not found." as const };
            }
            const customer = custRes.rows[0];

            const productIds = items.map((i) => i.productId);
            const prodRes = await client.query<{
              id: string;
              name: string;
              current_price: string;
            }>(
              `SELECT id, name, current_price::TEXT AS current_price
               FROM products
               WHERE org_id = $1 AND id = ANY($2) AND active = true`,
              [ctx.orgId, productIds]
            );

            const prodById = new Map(prodRes.rows.map((p) => [p.id, p]));
            const missingIds = productIds.filter((id) => !prodById.has(id));
            if (missingIds.length > 0) {
              return {
                error: "One or more products were not found or are inactive." as const,
              };
            }

            let totalCents = 0;
            const resolvedItems = items.map((item) => {
              const prod = prodById.get(item.productId)!;
              const unitPriceNum = Number(prod.current_price);
              const unitCents = Math.round(unitPriceNum * 100);
              const lineCents = unitCents * item.quantity;
              totalCents += lineCents;
              return {
                productId: prod.id,
                productName: prod.name,
                quantity: item.quantity,
                unitPrice: unitPriceNum,
                lineTotal: Number((lineCents / 100).toFixed(2)),
              };
            });
            const totalAmount = Number((totalCents / 100).toFixed(2));

            await client.query(
              `INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status, total_amount)
               VALUES ($1, $2, $3, $4, $5::date, 'completed', $6)`,
              [ctx.orgId, orderId, ctx.userId, customer.id, effectiveDate, totalAmount]
            );

            for (const line of resolvedItems) {
              const itemId = `oi-${crypto.randomUUID()}`;
              await client.query(
                `INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [ctx.orgId, itemId, orderId, line.productId, line.quantity, line.unitPrice]
              );
            }

            return {
              order: {
                id: orderId,
                orderDate: effectiveDate,
                customerId: customer.id,
                customerName: customer.name,
                status: "completed",
                totalAmount,
                items: resolvedItems,
              },
            };
          });

          if ("error" in created) {
            return errorToolResult(created.error ?? "Order validation failed.");
          }

          const o = created.order;
          const summary = [
            `Created order ${o.id} on ${o.orderDate} for ${o.customerName} (total: ${o.totalAmount}):`,
            ...o.items.map(
              (i) => `- ${i.productName}: ${i.quantity} x ${i.unitPrice} = ${i.lineTotal}`
            ),
          ].join("\n");

          return {
            content: [{ type: "text" as const, text: summary }],
            structuredContent: o,
          };
        } catch (err) {
          console.error("create_order error:", err instanceof Error ? err.message : "unknown");
          return errorToolResult(
            safeDbErrorMessage(err, "Failed to create order. No changes were saved.")
          );
        }
      }
    );

    server.registerTool(
      "answer_business_question",
      {
        title: "Answer Business Question",
        description:
          "Answer one of ten pre-reviewed business questions scoped strictly to your signed-in company (`org_id`). Runs a fixed parameterized SQL query — never raw SQL.",
        inputSchema: z.object({
          question: z
            .enum(businessQuestions)
            .describe("Which named sales question to run."),
        }),
        outputSchema: answerBusinessQuestionOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ question }) => {
        const ctx = getRequestContext();
        if (!ctx) return unavailableResult();

        try {
          const result = await forTenant(ctx, (client) =>
            client.query<Record<string, unknown>>(BUSINESS_QUESTION_SQL[question], [ctx.orgId])
          );

          return {
            content: [
              {
                type: "text" as const,
                text: `${question} (${result.rows.length} rows):\n${formatRows(result.rows)}`,
              },
            ],
            structuredContent: {
              question,
              rowCount: result.rows.length,
              rows: result.rows,
            },
          };
        } catch (err) {
          console.error(
            "answer_business_question error:",
            err instanceof Error ? err.message : "unknown"
          );
          return errorToolResult(safeDbErrorMessage(err, "Failed to answer business question."));
        }
      }
    );

    server.registerTool(
      "compare_designs",
      {
        title: "Compare Flat vs Normalized Design",
        description:
          "Run the same sales question against both the unnormalized staging spreadsheet (`staging.flat_sales`) and the normalized 3NF tables, and surface update, 1NF, or pricing anomalies caused by the flat design.",
        inputSchema: z.object({
          question: z
            .enum(compareQuestions)
            .describe("Which comparison question to evaluate across flat vs normalized tables."),
        }),
        outputSchema: compareDesignsOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ question }) => {
        const ctx = getRequestContext();
        if (!ctx) return unavailableResult();

        try {
          const { flatRows, normRows, anomalies } = await forTenant(ctx, async (client) => {
            const flatRes = await client.query<Record<string, unknown>>(
              FLAT_COMPARE_SQL[question],
              [ctx.orgId]
            );
            const normRes = await client.query<Record<string, unknown>>(
              NORMALIZED_COMPARE_SQL[question],
              [ctx.orgId]
            );

            const foundAnomalies: string[] = [];

            const cityDriftRes = await client.query<{
              customer_name: string;
              cities: string[];
            }>(
              `
              SELECT
                customer_name,
                ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities
              FROM staging.flat_sales
              WHERE org_id = $1
                AND customer_city IS NOT NULL
              GROUP BY customer_name
              HAVING COUNT(DISTINCT customer_city) > 1
              `,
              [ctx.orgId]
            );
            for (const row of cityDriftRes.rows) {
              foundAnomalies.push(
                `Update anomaly: "${row.customer_name}" has conflicting cities in staging.flat_sales (${row.cities.join(", ")}), whereas normalized customers keeps one canonical city.`
              );
            }

            const multiProductRes = await client.query<{
              product_name: string;
              order_date: string;
            }>(
              `
              SELECT product_name, to_char(order_date, 'YYYY-MM-DD') AS order_date
              FROM staging.flat_sales
              WHERE org_id = $1
                AND product_name LIKE '%,%'
              ORDER BY order_date
              `,
              [ctx.orgId]
            );
            for (const row of multiProductRes.rows) {
              foundAnomalies.push(
                `1NF violation: row on ${row.order_date} packs multiple products into one cell ("${row.product_name}"), which distorts flat top_products reporting until split into order_items.`
              );
            }

            const priceDriftRes = await client.query<{
              product_name: string;
              prices: string[];
            }>(
              `
              SELECT
                product_name,
                ARRAY_AGG(DISTINCT unit_price::TEXT ORDER BY unit_price::TEXT) AS prices
              FROM staging.flat_sales
              WHERE org_id = $1
                AND product_name NOT LIKE '%,%'
              GROUP BY product_name
              HAVING COUNT(DISTINCT unit_price) > 1
              `,
              [ctx.orgId]
            );
            for (const row of priceDriftRes.rows) {
              foundAnomalies.push(
                `Historical pricing (3NF exception): "${row.product_name}" sold at multiple prices (${row.prices.join(", ")}). Normalized products holds one current_price while order_items keeps unit_price as a deliberate copy on purpose.`
              );
            }

            return {
              flatRows: flatRes.rows,
              normRows: normRes.rows,
              anomalies: foundAnomalies,
            };
          });

          const text = [
            `Comparison for "${question}":`,
            "",
            "FLAT SPREADSHEET (staging.flat_sales):",
            formatRows(flatRows),
            "",
            "NORMALIZED 3NF TABLES:",
            formatRows(normRows),
            "",
            "ANOMALIES EXPOSED:",
            anomalies.length
              ? anomalies.map((a) => `- ${a}`).join("\n")
              : "- No anomalies detected for this company.",
          ].join("\n");

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              question,
              flatResult: flatRows,
              normalizedResult: normRows,
              anomalies,
            },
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
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        ...corsHeadersForDiscovery(),
      },
    }
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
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

    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      const authResponse = await auth.handler(request);
      return url.pathname.startsWith("/.well-known/")
        ? withCorsHeaders(authResponse)
        : authResponse;
    }

    if (url.pathname === "/mcp") {
      const mcpResource = `${requestOrigin}/mcp`;
      const protectedMcp = requireMcpAuth(
        auth,
        async (verifiedReq, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
          if (!userId || !orgId) {
            return jsonRpcErrorResponse(
              401,
              -32001,
              "Access token is missing required user or organization claims."
            );
          }

          const membership = await getUserMembership(env.AUTH_DB, userId, orgId);
          if (!membership) {
            return jsonRpcErrorResponse(
              403,
              -32003,
              "Forbidden: caller is not an active member of the token's organization."
            );
          }

          return requestStorage.run(
            {
              env,
              userId,
              orgId,
              role: membership.role,
            },
            () => handler(verifiedReq, env, ctx)
          );
        },
        {
          resource: mcpResource,
        }
      );

      return withCorsHeaders(await protectedMcp(request));
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
