import { createHash } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { Client } from "pg";
import { createCimdFetcher } from "../cimd-fetch";
import dbSource from "../db.ts?raw";
import indexSource from "../index.ts?raw";
import migrationSql from "../migrations/0001_better_auth.sql?raw";

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const MCP_URL = `${BASE_URL}/mcp`;
const DEMO_ORG_ID = "00000000-0000-0000-0000-000000000001";

const OWNER_DB_URL =
  (env as unknown as { DATABASE_URL?: string }).DATABASE_URL ?? "";
const APP_DB_URL =
  (env as unknown as { APP_DATABASE_URL?: string }).APP_DATABASE_URL ??
  (env as unknown as {
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?: string;
  }).CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
  OWNER_DB_URL;

const HAS_REAL_POSTGRES =
  Boolean(OWNER_DB_URL) &&
  !OWNER_DB_URL.includes("user:password@localhost") &&
  Boolean(APP_DB_URL) &&
  !APP_DB_URL.includes("password@localhost");

function sha256Base64Url(input: string): string {
  return createHash("sha256")
    .update(input)
    .digest("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("--"));
}

function mcpCallRequest(
  id: number,
  method: string,
  params: Record<string, unknown>,
  token: string
): Request {
  const headers: Record<string, string> = {
    Host: "localhost",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }

  return new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
        ...params,
      },
    }),
  });
}

async function callTool(
  id: number,
  token: string,
  name: string,
  arguments_: Record<string, unknown> = {}
) {
  const res = await SELF.fetch(
    mcpCallRequest(id, "tools/call", { name, arguments: arguments_ }, token)
  );
  const body = (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ text?: string }>;
      structuredContent?: unknown;
    };
    error?: { code: number; message: string };
  };
  return { status: res.status, ...body };
}

async function signUpAndGetToken(opts: {
  name: string;
  email: string;
  password: string;
}): Promise<{ accessToken: string; userId: string }> {
  const signUpRes = await SELF.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
    },
    body: JSON.stringify(opts),
  });
  if (signUpRes.status !== 200) {
    throw new Error(`sign-up failed (${signUpRes.status}): ${await signUpRes.text()}`);
  }
  const signUpCookie = signUpRes.headers.get("set-cookie");
  expect(signUpCookie).toBeTruthy();
  const cookieHeader = signUpCookie!
    .split(/,(?=[^;]+?=)/)
    .map((part) => part.split(";")[0].trim())
    .join("; ");
  const signUpJson = (await signUpRes.json()) as { user: { id: string } };

  const redirectUri = "https://client.example.com/callback";
  const regRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: `Test Client for ${opts.email}`,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (regRes.status !== 201) {
    throw new Error(`oauth2/register failed (${regRes.status}): ${await regRes.text()}`);
  }
  const regJson = (await regRes.json()) as { client_id: string };

  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const challenge = sha256Base64Url(verifier);
  const state = crypto.randomUUID();

  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "openid profile email mcp:tools");
  authUrl.searchParams.set("resource", MCP_URL);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);

  const authRes = await SELF.fetch(authUrl.toString(), {
    headers: { Cookie: cookieHeader },
    redirect: "manual",
  });
  if (authRes.status !== 302) {
    throw new Error(`oauth2/authorize failed (${authRes.status}): ${await authRes.text()}`);
  }
  const consentLocation = authRes.headers.get("location")!;
  expect(consentLocation).toContain("/consent");

  const consentUrl = new URL(consentLocation, BASE_URL);
  const consentRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
      Cookie: cookieHeader,
    },
    body: JSON.stringify({
      accept: true,
      oauth_query: consentUrl.search.slice(1),
    }),
  });
  if (consentRes.status !== 200) {
    throw new Error(`oauth2/consent failed (${consentRes.status}): ${await consentRes.text()}`);
  }
  const consentJson = (await consentRes.json()) as { redirect: boolean; url: string };
  const callbackUrl = new URL(consentJson.url);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: redirectUri,
      client_id: regJson.client_id,
      code_verifier: verifier,
      resource: MCP_URL,
    }).toString(),
  });
  if (tokenRes.status !== 200) {
    throw new Error(`oauth2/token failed (${tokenRes.status}): ${await tokenRes.text()}`);
  }
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  expect(tokenJson.access_token).toBeTruthy();

  return { accessToken: tokenJson.access_token, userId: signUpJson.user.id };
}

beforeAll(async () => {
  const statements = splitSqlStatements(migrationSql);
  for (const stmt of statements) {
    await env.AUTH_DB.prepare(stmt).run();
  }
});

describe("step-06 OAuth protection, discovery, and tool inventory", () => {
  it("returns 401 with WWW-Authenticate resource_metadata on unauthenticated /mcp calls", async () => {
    const res = await SELF.fetch(MCP_URL, {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("resource_metadata=");
    expect(wwwAuth).toContain("/.well-known/oauth-protected-resource/mcp");
  });

  it("publishes protected resource and authorization server metadata with CIMD and DCR fallback", async () => {
    const prRes = await SELF.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`
    );
    expect(prRes.status).toBe(200);
    const pr = (await prRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(pr.resource).toBe(MCP_URL);
    expect(pr.authorization_servers.length).toBeGreaterThan(0);

    const issuerUrl = new URL(pr.authorization_servers[0]);
    const issuerPath =
      issuerUrl.pathname === "/" ? "" : issuerUrl.pathname.replace(/\/$/, "");
    const asRes = await SELF.fetch(
      `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      client_id_metadata_document_supported?: boolean;
      registration_endpoint?: string;
    };
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.registration_endpoint).toContain("/oauth2/register");
  });

  it(
    "registers all 7 production tools with accurate annotations and enforces active D1 membership",
    { timeout: 20_000 },
    async () => {
    const alice = await signUpAndGetToken({
      name: "Alice Ops",
      email: `alice-ops-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      password: "Password123!",
    });

    const listRes = await SELF.fetch(
      mcpCallRequest(1, "tools/list", {}, alice.accessToken)
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result?: {
        tools?: Array<{
          name: string;
          annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        }>;
      };
    };
    const tools = listJson.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_order",
      "get_sales_summary",
      "list_orders",
    ]);

    for (const tool of tools) {
      if (tool.name === "create_order") {
        expect(tool.annotations?.readOnlyHint).toBe(false);
        expect(tool.annotations?.destructiveHint).toBe(false);
      } else {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    }

    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`)
      .bind(alice.userId)
      .run();

    const blocked = await SELF.fetch(
      mcpCallRequest(2, "tools/list", {}, alice.accessToken)
    );
    expect(blocked.status).toBe(403);
  });
});

describe("step-06 query & tenant-helper safety check", () => {
  it("ensures index.ts uses only forTenant, never imports pg or TRUNCATE, and filters every business query by org_id", () => {
    expect(indexSource).not.toMatch(/from\s+["']pg["']/);
    expect(indexSource).not.toMatch(/\bTRUNCATE\b/i);
    expect(indexSource).not.toMatch(/\bSECURITY\s+DEFINER\b/i);
    expect(dbSource).toContain("set_config('app.tenant_id', $1, true)");

    // Extract SQL template literals inside index.ts that touch business tables and verify org_id filter.
    const sqlLiterals = indexSource.match(/`[^`]*`/gs) ?? [];
    const businessTablePattern =
      /\bFROM\s+(?:staging\.flat_sales|customers|categories|products|orders|order_items)\b|\bINSERT\s+INTO\s+(?:staging\.flat_sales|customers|categories|products|orders|order_items)\b|\bUPDATE\s+(?:customers|categories|products|orders|order_items)\b/i;

    const businessQueries = sqlLiterals.filter((block) =>
      businessTablePattern.test(block)
    );
    expect(businessQueries.length).toBeGreaterThan(0);

    for (const queryBlock of businessQueries) {
      expect(queryBlock).toMatch(/\borg_id\b/);
    }
  });
});

describe("CIMD metadata fetcher security", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses HTTP ${status} redirects`, async () => {
      const fetcher = createCimdFetcher(
        async () =>
          new Response(null, {
            status,
            headers: { Location: "https://attacker.example/client.json" },
          })
      );

      await expect(
        fetcher("https://chatgpt.com/oauth/client.json")
      ).rejects.toThrow(/redirect/i);
    });
  }

  it("lets HTTP 304 Not Modified pass through for ETag revalidation", async () => {
    const fetcher = createCimdFetcher(
      async () =>
        new Response(null, {
          status: 304,
          headers: { ETag: '"abc123"' },
        })
    );

    const res = await fetcher("https://chatgpt.com/oauth/client.json", {
      headers: { "If-None-Match": '"abc123"' },
    });
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe('"abc123"');
  });

  it("rejects non-HTTPS or loopback CIMD URLs", async () => {
    const fetcher = createCimdFetcher();
    await expect(fetcher("http://chatgpt.com/oauth/client.json")).rejects.toThrow();
    await expect(fetcher("https://127.0.0.1/oauth/client.json")).rejects.toThrow();
  });
});

async function withDirectClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  let closing = false;
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    if (closing && /socket has been closed/i.test(err.message)) return;
    console.error("Test DB error:", err.message);
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

describe.skipIf(!HAS_REAL_POSTGRES)(
  "step-06 Neon least-privilege role, FORCE RLS, and cross-tenant Data Matrix",
  () => {
    let aliceToken = "";
    let aliceOrgId = "";
    let bobToken = "";
    let bobOrgId = "";
    let aliceCustomerId = "";
    let aliceProductId = "";
    let aliceOrderId = "";

    beforeAll(async () => {
      const alice = await signUpAndGetToken({
        name: "Alice Production",
        email: `alice-prod-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
        password: "Password123!",
      });
      aliceToken = alice.accessToken;

      const bob = await signUpAndGetToken({
        name: "Bob Rival",
        email: `bob-prod-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
        password: "Password123!",
      });
      bobToken = bob.accessToken;

      const aRow = await env.AUTH_DB.prepare(
        `SELECT organizationId FROM member WHERE userId = ? LIMIT 1`
      )
        .bind(alice.userId)
        .first<{ organizationId: string }>();
      aliceOrgId = aRow!.organizationId;

      const bRow = await env.AUTH_DB.prepare(
        `SELECT organizationId FROM member WHERE userId = ? LIMIT 1`
      )
        .bind(bob.userId)
        .first<{ organizationId: string }>();
      bobOrgId = bRow!.organizationId;

      await withDirectClient(OWNER_DB_URL, async (client) => {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);

        const flatRows = (
          await client.query(
            `SELECT customer_name, customer_email, customer_city, product_name, category,
                    quantity, unit_price, total_price, order_date, month, year
             FROM staging.flat_sales WHERE org_id = $1`,
            [DEMO_ORG_ID]
          )
        ).rows;
        const customers = (
          await client.query(
            `SELECT id, name, email, city FROM customers WHERE org_id = $1`,
            [DEMO_ORG_ID]
          )
        ).rows;
        const categories = (
          await client.query(
            `SELECT id, name, description FROM categories WHERE org_id = $1`,
            [DEMO_ORG_ID]
          )
        ).rows;
        const products = (
          await client.query(
            `SELECT id, name, category_id, current_price, unit, active FROM products WHERE org_id = $1`,
            [DEMO_ORG_ID]
          )
        ).rows;
        const orders = (
          await client.query(
            `SELECT id, user_id, customer_id, order_date, status, total_amount FROM orders WHERE org_id = $1`,
            [DEMO_ORG_ID]
          )
        ).rows;
        const orderItems = (
          await client.query(
            `SELECT id, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $1`,
            [DEMO_ORG_ID]
          )
        ).rows;

        aliceCustomerId = customers[0].id;
        aliceProductId = products[0].id;
        aliceOrderId = orders[0].id;

        await client.query("SELECT set_config('app.tenant_id', $1, true)", [aliceOrgId]);
        for (const r of flatRows) {
          await client.query(
            `INSERT INTO staging.flat_sales (org_id, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price, total_price, order_date, month, year)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              aliceOrgId,
              r.customer_name,
              r.customer_email,
              r.customer_city,
              r.product_name,
              r.category,
              r.quantity,
              r.unit_price,
              r.total_price,
              r.order_date,
              r.month,
              r.year,
            ]
          );
        }
        for (const c of customers) {
          await client.query(
            `INSERT INTO customers (org_id, id, name, email, city) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [aliceOrgId, c.id, c.name, c.email, c.city]
          );
        }
        for (const cat of categories) {
          await client.query(
            `INSERT INTO categories (org_id, id, name, description) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
            [aliceOrgId, cat.id, cat.name, cat.description]
          );
        }
        for (const p of products) {
          await client.query(
            `INSERT INTO products (org_id, id, name, category_id, current_price, unit, active) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
            [aliceOrgId, p.id, p.name, p.category_id, p.current_price, p.unit, p.active]
          );
        }
        for (const o of orders) {
          await client.query(
            `INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status, total_amount) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
            [aliceOrgId, o.id, o.user_id, o.customer_id, o.order_date, o.status, o.total_amount]
          );
        }
        for (const oi of orderItems) {
          await client.query(
            `INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
            [aliceOrgId, oi.id, oi.order_id, oi.product_id, oi.quantity, oi.unit_price]
          );
        }
        await client.query("COMMIT");
      });
    }, 30_000);

    afterAll(async () => {
      if (!aliceOrgId) return;
      await withDirectClient(OWNER_DB_URL, async (client) => {
        for (const org of [aliceOrgId, bobOrgId].filter(Boolean)) {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
          await client.query(`DELETE FROM order_items WHERE org_id = $1`, [org]);
          await client.query(`DELETE FROM orders WHERE org_id = $1`, [org]);
          await client.query(`DELETE FROM products WHERE org_id = $1`, [org]);
          await client.query(`DELETE FROM categories WHERE org_id = $1`, [org]);
          await client.query(`DELETE FROM customers WHERE org_id = $1`, [org]);
          await client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [org]);
          await client.query("COMMIT");
        }
      });
    }, 30_000);

    it(
      "enforces NOBYPASSRLS, FORCE ROW LEVEL SECURITY on all tables, and no TRUNCATE or DDL for connector role",
      { timeout: 20_000 },
      async () => {
        await withDirectClient(OWNER_DB_URL, async (client) => {
          const roleRes = await client.query<{
            rolbypassrls: boolean;
            rolsuper: boolean;
            rolcreatedb: boolean;
            rolcreaterole: boolean;
          }>(
            `SELECT rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
             FROM pg_roles
             WHERE rolname = 'stockroom_app'`
          );
          expect(roleRes.rows).toHaveLength(1);
          expect(roleRes.rows[0]).toEqual({
            rolbypassrls: false,
            rolsuper: false,
            rolcreatedb: false,
            rolcreaterole: false,
          });

          const rlsRes = await client.query<{
            relname: string;
            relrowsecurity: boolean;
            relforcerowsecurity: boolean;
          }>(
            `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE (n.nspname = 'public' AND c.relname IN ('customers','categories','products','orders','order_items'))
                OR (n.nspname = 'staging' AND c.relname = 'flat_sales')`
          );
          expect(rlsRes.rows).toHaveLength(6);
          for (const row of rlsRes.rows) {
            expect(row.relrowsecurity).toBe(true);
            expect(row.relforcerowsecurity).toBe(true);
          }
        });

        await withDirectClient(APP_DB_URL, async (client) => {
          await expect(
            client.query(`CREATE TABLE illegal_ddl_test (id INT)`)
          ).rejects.toThrow();
          await expect(client.query(`TRUNCATE TABLE orders`)).rejects.toThrow();
        });
      }
    );

    it(
      "data matrix: fails closed without tenant context and blocks cross-tenant reads & writes on every table",
      { timeout: 30_000 },
      async () => {
        const tables = [
          "staging.flat_sales",
          "customers",
          "categories",
          "products",
          "orders",
          "order_items",
        ];

        await withDirectClient(APP_DB_URL, async (client) => {
          // 1. Outside any transaction/tenant (simulating Bug #2: query outside forTenant) -> fails closed!
          for (const tbl of tables) {
            const res = await client.query(`SELECT COUNT(*)::int AS cnt FROM ${tbl}`);
            expect(res.rows[0].cnt).toBe(0);
          }

          // 2. Act as Bob (Company B) against every table -> cannot see or mutate Alice's rows
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [bobOrgId]);

          for (const tbl of tables) {
            const readRes = await client.query(
              `SELECT COUNT(*)::int AS cnt FROM ${tbl} WHERE org_id = $1`,
              [aliceOrgId]
            );
            expect(readRes.rows[0].cnt).toBe(0);
          }

          // Catches WITH CHECK violations (Bug #1): Bob cannot insert a row stamped with Alice's org_id
          await expect(
            client.query(
              `INSERT INTO customers (org_id, id, name, city) VALUES ($1, 'evil-cust', 'Evil', 'Lahore')`,
              [aliceOrgId]
            )
          ).rejects.toThrow(/row-level security policy/i);

          await client.query("ROLLBACK");
        });
      }
    );

    it(
      "list_orders, get_sales_summary, create_order, and get_order enforce pagination, atomic transactions, and identical not-found errors",
      { timeout: 45_000 },
      async () => {
        // 1. Alice pages through orders (limit = 3)
        const page1 = await callTool(10, aliceToken, "list_orders", { limit: 3 });
        expect(page1.result?.isError).not.toBe(true);
        const p1 = page1.result?.structuredContent as {
          count: number;
          nextCursor: string | null;
          orders: Array<{ id: string }>;
        };
        expect(p1.count).toBe(3);
        expect(p1.nextCursor).toBeTruthy();

        const page2 = await callTool(11, aliceToken, "list_orders", {
          limit: 3,
          cursor: p1.nextCursor!,
        });
        expect(page2.result?.isError).not.toBe(true);
        const p2 = page2.result?.structuredContent as {
          count: number;
          orders: Array<{ id: string }>;
        };
        expect(p2.count).toBeGreaterThan(0);
        const ids1 = new Set(p1.orders.map((o) => o.id));
        for (const o of p2.orders) {
          expect(ids1.has(o.id)).toBe(false);
        }

        // 2. Sales summary for Alice vs Bob
        const summary = await callTool(12, aliceToken, "get_sales_summary", {
          groupBy: "customer",
        });
        expect(summary.result?.isError).not.toBe(true);
        expect(
          (summary.result?.structuredContent as { totalOrders: number }).totalOrders
        ).toBeGreaterThan(0);

        // 3. Atomic create_order + rollback on bad product + cross-tenant get_order identical error
        const created = await callTool(13, aliceToken, "create_order", {
          customerId: aliceCustomerId,
          orderDate: "2026-04-01",
          items: [{ productId: aliceProductId, quantity: 3 }],
        });
        expect(created.result?.isError).not.toBe(true);
        const createdOrder = created.result?.structuredContent as {
          id: string;
          totalAmount: number;
        };
        expect(createdOrder.totalAmount).toBeGreaterThan(0);

        const badOrder = await callTool(14, aliceToken, "create_order", {
          customerId: aliceCustomerId,
          items: [{ productId: "nonexistent-product", quantity: 2 }],
        });
        expect(badOrder.result?.isError).toBe(true);

        const bobReadsMissing = await callTool(15, bobToken, "get_order", {
          orderId: "nonexistent-order-id",
        });
        const bobReadsAlice = await callTool(16, bobToken, "get_order", {
          orderId: aliceOrderId,
        });
        expect(bobReadsMissing.result?.isError).toBe(true);
        expect(bobReadsAlice.result?.isError).toBe(true);
        expect(bobReadsAlice.result?.content?.[0]?.text).toBe(
          bobReadsMissing.result?.content?.[0]?.text
        );
        expect(bobReadsAlice.result?.content?.[0]?.text).toBe("Order not found.");
      }
    );
  }
);
