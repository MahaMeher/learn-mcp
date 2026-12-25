import { createHash } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import indexSource from "../../index.ts?raw";
import migrationSql from "../../migrations/0001_better_auth.sql?raw";
import orderFormSource from "../../widgets/src/order-form.tsx?raw";
import ordersTableSource from "../../widgets/src/orders-table.tsx?raw";
import salesChartSource from "../../widgets/src/sales-chart.tsx?raw";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
} from "../../widgets-generated";

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const MCP_URL = `${BASE_URL}/mcp`;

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
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
  if (typeof params.uri === "string") headers["Mcp-Name"] = params.uri;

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

async function signUpAndGetToken(): Promise<string> {
  const email = `widget-test-${crypto.randomUUID().slice(0, 6)}@stockroom.example`;
  const signUpRes = await SELF.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE_URL },
    body: JSON.stringify({ name: "Widget Tester", email, password: "Password123!" }),
  });
  const cookieHeader = signUpRes.headers
    .get("set-cookie")!
    .split(/,(?=[^;]+?=)/)
    .map((p) => p.split(";")[0].trim())
    .join("; ");

  const redirectUri = "https://client.example.com/callback";
  const regRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Widget Test Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const regJson = (await regRes.json()) as { client_id: string };
  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "openid profile email mcp:tools");
  authUrl.searchParams.set("resource", MCP_URL);
  authUrl.searchParams.set("code_challenge", sha256Base64Url(verifier));
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", crypto.randomUUID());

  const authRes = await SELF.fetch(authUrl.toString(), {
    headers: { Cookie: cookieHeader },
    redirect: "manual",
  });
  const consentUrl = new URL(authRes.headers.get("location")!, BASE_URL);
  const consentRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
      Cookie: cookieHeader,
    },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
  });
  const code = new URL(((await consentRes.json()) as { url: string }).url).searchParams.get(
    "code"
  )!;
  const tokenRes = await SELF.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: regJson.client_id,
      code_verifier: verifier,
      resource: MCP_URL,
    }).toString(),
  });
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

beforeAll(async () => {
  for (const stmt of splitSqlStatements(migrationSql)) {
    await env.AUTH_DB.prepare(stmt).run();
  }
});

describe("step-09 MCP Apps widgets & portability", () => {
  it("bundles three self-contained HTML widgets with no CDN scripts or window.openai calls", () => {
    for (const html of [ORDERS_TABLE_HTML, SALES_CHART_HTML, ORDER_FORM_HTML]) {
      expect(html).toContain("<script");
      expect(html).not.toMatch(/<script[^>]+src=/i);
      expect(html).not.toMatch(/https?:\/\/cdn\./i);
      expect(html).not.toContain("window.openai");
    }
    for (const src of [ordersTableSource, salesChartSource, orderFormSource]) {
      expect(src).not.toContain("window.openai");
      expect(src).not.toContain("dangerouslySetInnerHTML");
      expect(src).not.toContain("innerHTML");
    }
    expect(indexSource).not.toMatch(/from\s+["']pg["']/);
  });

  it(
    "registers ui:// resources and links list_orders, get_sales_summary, and create_order via _meta.ui.resourceUri",
    { timeout: 30_000 },
    async () => {
      const token = await signUpAndGetToken();

      const resList = await SELF.fetch(mcpCallRequest(1, "resources/list", {}, token));
      expect(resList.status).toBe(200);
      const resJson = (await resList.json()) as {
        result?: { resources?: Array<{ uri: string; mimeType?: string }> };
      };
      const uris = (resJson.result?.resources ?? [])
        .map((r) => r.uri)
        .filter((u) => u.startsWith("ui://"))
        .sort();
      expect(uris).toEqual([
        "ui://stockroom/order-form.html",
        "ui://stockroom/orders-table.html",
        "ui://stockroom/sales-chart.html",
      ]);

      const readRes = await SELF.fetch(
        mcpCallRequest(2, "resources/read", { uri: "ui://stockroom/orders-table.html" }, token)
      );
      expect(readRes.status).toBe(200);
      const readJson = (await readRes.json()) as {
        result?: { contents?: Array<{ mimeType?: string; text?: string }> };
      };
      expect(readJson.result?.contents?.[0]?.mimeType).toBe("text/html;profile=mcp-app");
      expect(readJson.result?.contents?.[0]?.text).toContain("Sales Orders");

      const toolsRes = await SELF.fetch(mcpCallRequest(3, "tools/list", {}, token));
      const toolsJson = (await toolsRes.json()) as {
        result?: {
          tools?: Array<{
            name: string;
            _meta?: { ui?: { resourceUri?: string } };
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
        };
      };
      const tools = toolsJson.result?.tools ?? [];
      for (const tool of tools) {
        const props = Object.keys(tool.inputSchema?.properties ?? {});
        for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
          expect(props).not.toContain(forbidden);
        }
      }
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("list_orders")?._meta?.ui?.resourceUri).toBe(
        "ui://stockroom/orders-table.html"
      );
      expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(
        "ui://stockroom/sales-chart.html"
      );
      expect(byName.get("create_order")?._meta?.ui?.resourceUri).toBe(
        "ui://stockroom/order-form.html"
      );
    }
  );
});
