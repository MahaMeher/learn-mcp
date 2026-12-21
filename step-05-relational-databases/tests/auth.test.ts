import { createHash } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, SELF } from "cloudflare:test";
import { Client } from "pg";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createCimdFetcher } from "../cimd-fetch";
import migrationSql from "../migrations/0001_better_auth.sql?raw";

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const MCP_URL = `${BASE_URL}/mcp`;
const DEMO_ORG_ID = "00000000-0000-0000-0000-000000000001";
const DATABASE_URL =
  (env as unknown as { DATABASE_URL?: string }).DATABASE_URL ?? "";
const HAS_REAL_POSTGRES =
  Boolean(DATABASE_URL) && !DATABASE_URL.includes("user:password@localhost");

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

describe("step-05 OAuth protection, discovery, and sales tool surface", () => {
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

  it("exposes only the three read-only sales tools and blocks removed D1 members", async () => {
    const alice = await signUpAndGetToken({
      name: "Alice Analyst",
      email: `alice-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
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
          annotations?: { readOnlyHint?: boolean };
        }>;
      };
    };
    const tools = listJson.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
    ]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
    }

    // Removing the user from D1 immediately blocks /mcp calls (403)
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`)
      .bind(alice.userId)
      .run();

    const blockedRes = await SELF.fetch(
      mcpCallRequest(2, "tools/list", {}, alice.accessToken)
    );
    expect(blockedRes.status).toBe(403);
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

describe.skipIf(!HAS_REAL_POSTGRES)(
  "step-05 Neon Postgres schema, business questions, and flat vs 3NF comparisons",
  () => {
    let aliceToken = "";
    let aliceOrgId = "";
    let bobToken = "";

    beforeAll(async () => {
      const alice = await signUpAndGetToken({
        name: "Alice Sales",
        email: `alice-sales-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
        password: "Password123!",
      });
      aliceToken = alice.accessToken;

      const bob = await signUpAndGetToken({
        name: "Bob Rival",
        email: `bob-rival-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
        password: "Password123!",
      });
      bobToken = bob.accessToken;

      const row = await env.AUTH_DB.prepare(
        `SELECT organizationId FROM member WHERE userId = ? LIMIT 1`
      )
        .bind(alice.userId)
        .first<{ organizationId: string }>();
      aliceOrgId = row!.organizationId;

      let closing = false;
      const client = new Client({ connectionString: DATABASE_URL });
      client.on("error", (err) => {
        if (closing && /socket has been closed/i.test(err.message)) return;
        console.error("Test setup Postgres error:", err.message);
      });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO staging.flat_sales (org_id, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price, total_price, order_date, month, year)
           SELECT $2, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price, total_price, order_date, month, year
           FROM staging.flat_sales WHERE org_id = $1`,
          [DEMO_ORG_ID, aliceOrgId]
        );
        await client.query(
          `INSERT INTO customers (org_id, id, name, email, city)
           SELECT $2, id, name, email, city FROM customers WHERE org_id = $1
           ON CONFLICT DO NOTHING`,
          [DEMO_ORG_ID, aliceOrgId]
        );
        await client.query(
          `INSERT INTO categories (org_id, id, name, description)
           SELECT $2, id, name, description FROM categories WHERE org_id = $1
           ON CONFLICT DO NOTHING`,
          [DEMO_ORG_ID, aliceOrgId]
        );
        await client.query(
          `INSERT INTO products (org_id, id, name, category_id, current_price, unit, active)
           SELECT $2, id, name, category_id, current_price, unit, active FROM products WHERE org_id = $1
           ON CONFLICT DO NOTHING`,
          [DEMO_ORG_ID, aliceOrgId]
        );
        await client.query(
          `INSERT INTO orders (org_id, id, user_id, customer_id, order_date, status, total_amount)
           SELECT $2, id, user_id, customer_id, order_date, status, total_amount FROM orders WHERE org_id = $1
           ON CONFLICT DO NOTHING`,
          [DEMO_ORG_ID, aliceOrgId]
        );
        await client.query(
          `INSERT INTO order_items (org_id, id, order_id, product_id, quantity, unit_price)
           SELECT $2, id, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $1
           ON CONFLICT DO NOTHING`,
          [DEMO_ORG_ID, aliceOrgId]
        );
        await client.query("COMMIT");
      } finally {
        closing = true;
        await client.end().catch(() => {});
      }
    }, 30_000);

    afterAll(async () => {
      if (!aliceOrgId) return;
      let closing = false;
      const client = new Client({ connectionString: DATABASE_URL });
      client.on("error", (err) => {
        if (closing && /socket has been closed/i.test(err.message)) return;
        console.error("Test cleanup Postgres error:", err.message);
      });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query(`DELETE FROM order_items WHERE org_id = $1`, [aliceOrgId]);
        await client.query(`DELETE FROM orders WHERE org_id = $1`, [aliceOrgId]);
        await client.query(`DELETE FROM products WHERE org_id = $1`, [aliceOrgId]);
        await client.query(`DELETE FROM categories WHERE org_id = $1`, [aliceOrgId]);
        await client.query(`DELETE FROM customers WHERE org_id = $1`, [aliceOrgId]);
        await client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [aliceOrgId]);
        await client.query("COMMIT");
      } finally {
        closing = true;
        await client.end().catch(() => {});
      }
    }, 30_000);

    it(
      "describe_schema lists all five normalized tables with composite keys and FKs",
      { timeout: 20_000 },
      async () => {
      const res = await callTool(10, aliceToken, "describe_schema");
      expect(res.result?.isError).not.toBe(true);
      const data = res.result?.structuredContent as {
        tables: Array<{
          name: string;
          columns: Array<{ name: string; primaryKey: boolean }>;
        }>;
      };
      expect(data.tables.map((t) => t.name).sort()).toEqual([
        "categories",
        "customers",
        "order_items",
        "orders",
        "products",
      ]);
      const ordersTable = data.tables.find((t) => t.name === "orders")!;
      expect(
        ordersTable.columns
          .filter((c) => c.primaryKey)
          .map((c) => c.name)
          .sort()
      ).toEqual(["id", "org_id"]);
    }
    );

    it(
      "answers all 10 named business questions for Alice and isolates Bob's company",
      { timeout: 45_000 },
      async () => {
      const questions = [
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
      ];

      for (let i = 0; i < questions.length; i++) {
        const res = await callTool(20 + i, aliceToken, "answer_business_question", {
          question: questions[i],
        });
        expect(res.result?.isError).not.toBe(true);
        const data = res.result?.structuredContent as { rowCount: number };
        expect(data.rowCount).toBeGreaterThan(0);
      }

      const bobRes = await callTool(40, bobToken, "answer_business_question", {
        question: "monthly_revenue",
      });
      expect(bobRes.result?.isError).not.toBe(true);
      expect(
        (bobRes.result?.structuredContent as { rowCount: number }).rowCount
      ).toBe(0);
    }
    );

    it(
      "compare_designs highlights update, 1NF, and pricing anomalies",
      { timeout: 20_000 },
      async () => {
      const res = await callTool(50, aliceToken, "compare_designs", {
        question: "sales_by_region",
      });
      expect(res.result?.isError).not.toBe(true);
      const data = res.result?.structuredContent as {
        anomalies: string[];
      };
      expect(data.anomalies.some((a) => /Update anomaly/i.test(a))).toBe(true);
      expect(data.anomalies.some((a) => /1NF violation/i.test(a))).toBe(true);
      expect(data.anomalies.some((a) => /copy on purpose/i.test(a))).toBe(true);
    }
    );
  }
);
