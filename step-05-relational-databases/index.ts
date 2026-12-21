import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { z } from "zod";
import { type AuthEnv, createAuth, getUserMembership } from "./auth";
import { renderConsentPage, renderLoginPage } from "./pages";

export type Env = AuthEnv & {
  DATABASE_URL: string;
};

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

async function withPgClient<T>(
  env: Env,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString || connectionString.includes("user:password@localhost")) {
    throw new Error(
      "DATABASE_URL is not configured. Set your Neon connection string in .dev.vars or with `npx wrangler secret put DATABASE_URL`."
    );
  }

  let closing = false;
  const client = new Client({ connectionString });
  // Log dropped connections instead of letting an unhandled Client error crash the Worker.
  // pg-cloudflare emits "This socket has been closed" when reader/closed settle during end().
  client.on("error", (err) => {
    if (closing && /socket has been closed/i.test(err.message)) return;
    console.error("Neon Postgres client error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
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

export const handler = createMcpHandler(
  () => {
    const server = new McpServer({
      name: "learn-mcp-step-05",
      version: "1.0.0",
    });

    server.registerTool(
      "describe_schema",
      {
        title: "Describe Sales Database Schema",
        description:
          "Inspect the normalized 3NF sales tables (customers, categories, products, orders, order_items), including column types, NOT NULL rules, primary keys, and foreign keys. Use this first to understand the database structure.",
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
          const result = await withPgClient(ctx.env, (client) =>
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
          return errorToolResult(
            `Failed to describe schema: ${err instanceof Error ? err.message : String(err)}`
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

        const sql = BUSINESS_QUESTION_SQL[question];

        try {
          const result = await withPgClient(ctx.env, (client) =>
            client.query<Record<string, unknown>>(sql, [ctx.orgId])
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
          return errorToolResult(
            `Failed to run "${question}": ${err instanceof Error ? err.message : String(err)}`
          );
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
          const { flatRows, normRows, anomalies } = await withPgClient(
            ctx.env,
            async (client) => {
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
            }
          );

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
          return errorToolResult(
            `Failed to compare designs: ${err instanceof Error ? err.message : String(err)}`
          );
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
