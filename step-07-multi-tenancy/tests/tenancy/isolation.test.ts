import { createHash } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createCimdFetcher } from "../../cimd-fetch";
import { resolveTenantConnectionString } from "../../db";
import indexSource from "../../index.ts?raw";
import migrationSql from "../../migrations/0001_better_auth.sql?raw";
import {
  createTenantEnvelope,
  isTenantAdmin,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../tenant";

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
}): Promise<{ accessToken: string; userId: string; orgId: string }> {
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
  const regJson = (await regRes.json()) as { client_id: string };

  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const challenge = sha256Base64Url(verifier);

  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", regJson.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "openid profile email mcp:tools");
  authUrl.searchParams.set("resource", MCP_URL);
  authUrl.searchParams.set("code_challenge", challenge);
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
    body: JSON.stringify({
      accept: true,
      oauth_query: consentUrl.search.slice(1),
    }),
  });
  const consentJson = (await consentRes.json()) as { url: string };
  const code = new URL(consentJson.url).searchParams.get("code")!;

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
  const tokenJson = (await tokenRes.json()) as { access_token: string };

  const mRow = await env.AUTH_DB.prepare(
    `SELECT organizationId FROM member WHERE userId = ? LIMIT 1`
  )
    .bind(signUpJson.user.id)
    .first<{ organizationId: string }>();

  return {
    accessToken: tokenJson.access_token,
    userId: signUpJson.user.id,
    orgId: mRow!.organizationId,
  };
}

beforeAll(async () => {
  const statements = splitSqlStatements(migrationSql);
  for (const stmt of statements) {
    await env.AUTH_DB.prepare(stmt).run();
  }
});

describe("step-07 tenant helpers and router", () => {
  const sharedCtx: TenantContext = {
    orgId: "org-shared-1",
    userId: "user-1",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
    requestId: "req-1",
  };
  const dedicatedCtx: TenantContext = {
    orgId: "org-ent-1",
    userId: "user-2",
    role: "member",
    tier: "dedicated",
    databaseBinding: "ENTERPRISE_HYPERDRIVE",
    requestId: "req-2",
  };

  it("prefixes and sanitizes KV keys and Durable Object names", () => {
    expect(tenantKey(sharedCtx, "settings")).toBe("org:org-shared-1:settings");
    expect(tenantKey(sharedCtx, "cache", "top products")).toBe(
      "org:org-shared-1:cache:top-products"
    );
    expect(tenantObjectName(sharedCtx, "user")).toBe("org:org-shared-1:user:user-1");
    expect(tenantObjectName(sharedCtx, "company")).toBe("org:org-shared-1");
    expect(createTenantEnvelope(sharedCtx)).toEqual({
      orgId: "org-shared-1",
      userId: "user-1",
      requestId: "req-1",
    });
    expect(isTenantAdmin(sharedCtx)).toBe(true);
    expect(isTenantAdmin(dedicatedCtx)).toBe(false);
  });

  it("routes shared tenants to HYPERDRIVE and dedicated tenants to ENTERPRISE_HYPERDRIVE", () => {
    const fakeEnv = {
      ...env,
      HYPERDRIVE: { connectionString: "postgresql://shared-host/db" },
      ENTERPRISE_HYPERDRIVE: { connectionString: "postgresql://enterprise-host/db" },
    };
    expect(resolveTenantConnectionString(fakeEnv, sharedCtx)).toBe(
      "postgresql://shared-host/db"
    );
    expect(resolveTenantConnectionString(fakeEnv, dedicatedCtx)).toBe(
      "postgresql://enterprise-host/db"
    );
  });

  it("keeps index.ts free of direct pg imports", () => {
    expect(indexSource).not.toMatch(/from\s+["']pg["']/);
    expect(indexSource).not.toMatch(/\bTRUNCATE\b/i);
  });
});

describe("step-07 cross-tenant isolation & company tools", () => {
  it(
    "never accepts org_id/user_id in tool schemas and isolates settings/members across companies",
    { timeout: 30_000 },
    async () => {
      const alice = await signUpAndGetToken({
        name: "Alice Admin",
        email: `alice-mt-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
        password: "Password123!",
      });
      const bob = await signUpAndGetToken({
        name: "Bob Member",
        email: `bob-mt-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
        password: "Password123!",
      });

      // 1. Inspect every tool schema: none may accept org_id, orgId, user_id, or userId
      const listRes = await SELF.fetch(
        mcpCallRequest(1, "tools/list", {}, alice.accessToken)
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        result?: {
          tools?: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
        };
      };
      const tools = listJson.result?.tools ?? [];
      expect(tools.length).toBeGreaterThanOrEqual(10);
      for (const tool of tools) {
        const props = Object.keys(tool.inputSchema?.properties ?? {});
        for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
          expect(props).not.toContain(forbidden);
        }
      }

      // 2. KV cache isolation: Alice and Bob have distinct org:<orgId>:settings keys
      await env.SETTINGS_KV.put(
        tenantKey({ orgId: alice.orgId }, "settings"),
        JSON.stringify({ currency: "USD", fiscalYearStartMonth: 4, salesThreshold: 12000 })
      );
      await env.SETTINGS_KV.put(
        tenantKey({ orgId: bob.orgId }, "settings"),
        JSON.stringify({ currency: "EUR", fiscalYearStartMonth: 1, salesThreshold: 99000 })
      );

      const aliceSettings = await callTool(2, alice.accessToken, "get_company_settings");
      expect(aliceSettings.result?.structuredContent).toMatchObject({
        currency: "USD",
        fiscalYearStartMonth: 4,
        salesThreshold: 12000,
        source: "cache",
      });

      const bobSettings = await callTool(3, bob.accessToken, "get_company_settings");
      expect(bobSettings.result?.structuredContent).toMatchObject({
        currency: "EUR",
        fiscalYearStartMonth: 1,
        salesThreshold: 99000,
        source: "cache",
      });

      // 3. list_my_companies shows only caller's active company
      const aliceCompanies = await callTool(4, alice.accessToken, "list_my_companies");
      expect(aliceCompanies.result?.structuredContent).toMatchObject({
        activeCompanyId: alice.orgId,
        activeRole: "admin",
      });

      // 4. Demoted member gets 403 on admin-only tools
      await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`)
        .bind(bob.userId)
        .run();

      const bobUpdate = await callTool(5, bob.accessToken, "update_company_settings", {
        currency: "GBP",
      });
      expect(bobUpdate.result?.isError).toBe(true);
      expect(bobUpdate.result?.content?.[0]?.text).toContain("403 Forbidden");

      const bobInvite = await callTool(6, bob.accessToken, "invite_member", {
        email: "new@stockroom.example",
        role: "member",
      });
      expect(bobInvite.result?.isError).toBe(true);
      expect(bobInvite.result?.content?.[0]?.text).toContain("403 Forbidden");

      const bobRemove = await callTool(7, bob.accessToken, "remove_member", {
        email: "alice@stockroom.example",
      });
      expect(bobRemove.result?.isError).toBe(true);
      expect(bobRemove.result?.content?.[0]?.text).toContain("403 Forbidden");

      // 5. Alice (admin) can invite a teammate
      const inviteRes = await callTool(8, alice.accessToken, "invite_member", {
        email: "teammate@stockroom.example",
        role: "member",
      });
      expect(inviteRes.result?.isError).not.toBe(true);
      expect(
        (inviteRes.result?.structuredContent as { invitationId: string }).invitationId
      ).toBeTruthy();

      // 6. Removal takes effect immediately on the very next /mcp request
      await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`)
        .bind(bob.userId)
        .run();
      const bobAfterRemoval = await SELF.fetch(
        mcpCallRequest(9, "tools/list", {}, bob.accessToken)
      );
      expect(bobAfterRemoval.status).toBe(403);
    }
  );
});

describe("CIMD metadata fetcher security", () => {
  it("refuses HTTP 302 redirects and non-HTTPS URLs", async () => {
    const fetcher = createCimdFetcher(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://attacker.example/client.json" },
        })
    );
    await expect(fetcher("https://chatgpt.com/oauth/client.json")).rejects.toThrow(
      /redirect/i
    );
    await expect(fetcher("http://chatgpt.com/oauth/client.json")).rejects.toThrow();
  });
});
