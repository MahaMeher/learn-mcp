import { createHash } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import indexSource from "../../index.ts?raw";
import migrationSql from "../../migrations/0001_better_auth.sql?raw";
import { tenantObjectName } from "../../tenant";
import { RATE_LIMIT_MAX_WRITES } from "../../user-state";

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
  const email = `do-${crypto.randomUUID().slice(0, 6)}@stockroom.example`;
  const signUpRes = await SELF.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE_URL },
    body: JSON.stringify({ name: "DO Tester", email, password: "Password123!" }),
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
      client_name: "DO Test Client",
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
  const code = new URL(
    ((await consentRes.json()) as { url: string }).url
  ).searchParams.get("code")!;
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

describe("step-11 UserState Durable Object", () => {
  it("exports UserState and keeps /mcp stateless with createMcpHandler", () => {
    expect(indexSource).toMatch(/export\s*\{[^}]*\bUserState\b[^}]*\}/);
    expect(indexSource).toContain("createMcpHandler(");
    expect(indexSource).not.toContain("extends McpAgent");
  });

  it("isolates two users with the same userId in different companies", async () => {
    const nameA = tenantObjectName({ orgId: "org-alpha", userId: "shared-user-1" }, "user");
    const nameB = tenantObjectName({ orgId: "org-beta", userId: "shared-user-1" }, "user");
    expect(nameA).not.toBe(nameB);
    expect(nameA).toBe("org:org-alpha:user:shared-user-1");
    expect(nameB).toBe("org:org-beta:user:shared-user-1");

    const stubA = env.USER_STATE.get(env.USER_STATE.idFromName(nameA));
    const stubB = env.USER_STATE.get(env.USER_STATE.idFromName(nameB));

    await stubA.addToDraft({ customerId: "cust-alpha", productId: "prod-1", quantity: 3 });
    const draftA = await stubA.getDraft();
    const draftB = await stubB.getDraft();

    expect(draftA?.customerId).toBe("cust-alpha");
    expect(draftB).toBeNull();
  });

  it("supports draft order lifecycle through MCP tools (add_to_draft, view_draft, clear_draft)", async () => {
    const token = await signUpAndGetToken();

    const add1 = await SELF.fetch(
      mcpCallRequest(
        1,
        "tools/call",
        { name: "add_to_draft", arguments: { customerId: "cust-101" } },
        token
      )
    );
    expect(add1.status).toBe(200);

    const add2 = await SELF.fetch(
      mcpCallRequest(
        2,
        "tools/call",
        { name: "add_to_draft", arguments: { productId: "prod-a", quantity: 2 } },
        token
      )
    );
    expect(add2.status).toBe(200);

    const view = await SELF.fetch(
      mcpCallRequest(3, "tools/call", { name: "view_draft", arguments: {} }, token)
    );
    const viewJson = (await view.json()) as {
      result?: {
        structuredContent?: {
          hasDraft: boolean;
          draft: { customerId: string; items: Array<{ productId: string; quantity: number }> };
        };
      };
    };
    expect(viewJson.result?.structuredContent?.hasDraft).toBe(true);
    expect(viewJson.result?.structuredContent?.draft.customerId).toBe("cust-101");
    expect(viewJson.result?.structuredContent?.draft.items).toEqual([
      { productId: "prod-a", quantity: 2 },
    ]);

    const cleared = await SELF.fetch(
      mcpCallRequest(4, "tools/call", { name: "clear_draft", arguments: {} }, token)
    );
    const clearedJson = (await cleared.json()) as {
      result?: { structuredContent?: { cleared: boolean } };
    };
    expect(clearedJson.result?.structuredContent?.cleared).toBe(true);
  });

  it("enforces exact per-user write rate limit under simultaneous concurrent calls", async () => {
    const objName = tenantObjectName(
      { orgId: `org-rl-${crypto.randomUUID().slice(0, 6)}`, userId: "burst-user" },
      "user"
    );
    const stub = env.USER_STATE.get(env.USER_STATE.idFromName(objName));

    // Fire 25 truly simultaneous calls against the same UserState Durable Object.
    const results = await Promise.all(
      Array.from({ length: RATE_LIMIT_MAX_WRITES + 5 }, () => stub.checkAndConsumeWriteLimit())
    );
    const allowed = results.filter((r) => r.allowed).length;
    const blocked = results.filter((r) => !r.allowed);

    expect(allowed).toBe(RATE_LIMIT_MAX_WRITES);
    expect(blocked.length).toBe(5);
    for (const b of blocked) {
      if (!b.allowed) {
        expect(b.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(b.resetAt).toBeTruthy();
      }
    }
  });
});
