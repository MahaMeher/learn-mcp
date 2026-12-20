import { createHash } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createCimdFetcher } from "../cimd-fetch";
import migrationSql from "../migrations/0001_better_auth.sql?raw";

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
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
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

  // Register a public PKCE OAuth client via DCR fallback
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

describe("step-04 OAuth protection, tenant isolation, and role checks", () => {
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
    const issuerPath = issuerUrl.pathname === "/" ? "" : issuerUrl.pathname.replace(/\/$/, "");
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

  it("isolates notes per company & user and enforces admin role on list_company_members", async () => {
    const alice = await signUpAndGetToken({
      name: "Alice Admin",
      email: `alice-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      password: "Password123!",
    });

    const bob = await signUpAndGetToken({
      name: "Bob Member",
      email: `bob-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      password: "Password123!",
    });

    // Alice creates a private note
    const created = await callTool(1, alice.accessToken, "create_note", {
      title: "Alice Private Note",
      text: "Confidential Karachi pricing.",
    });
    expect(created.status).toBe(200);
    expect(created.result?.isError).not.toBe(true);
    const noteId = (created.result?.structuredContent as { id: string }).id;

    // Alice can read her own note
    const aliceGet = await callTool(2, alice.accessToken, "get_note", { id: noteId });
    expect(aliceGet.result?.isError).not.toBe(true);
    expect(aliceGet.result?.content?.[0]?.text).toContain("Confidential Karachi pricing");

    // Bob cannot read Alice's note by ID (tool or resource) or see it in list_notes
    const bobGet = await callTool(3, bob.accessToken, "get_note", { id: noteId });
    expect(bobGet.result?.isError).toBe(true);
    expect(bobGet.result?.content?.[0]?.text).toContain("No note found");

    const bobReadRes = await SELF.fetch(
      mcpCallRequest(4, "resources/read", { uri: `note://${noteId}` }, bob.accessToken)
    );
    const bobReadBody = (await bobReadRes.json()) as { error?: { code: number } };
    expect(bobReadBody.error?.code).toBe(-32602);

    const bobList = await callTool(5, bob.accessToken, "list_notes", {});
    expect((bobList.result?.structuredContent as { count: number }).count).toBe(0);

    // Alice is admin of her personal company and can call list_company_members
    const aliceMembers = await callTool(6, alice.accessToken, "list_company_members");
    expect(aliceMembers.result?.isError).not.toBe(true);
    expect(
      (aliceMembers.result?.structuredContent as { count: number }).count
    ).toBe(1);

    // Demote Bob to "member" in D1 and confirm he gets a 403-style error on list_company_members
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`)
      .bind(bob.userId)
      .run();

    const bobMembers = await callTool(7, bob.accessToken, "list_company_members");
    expect(bobMembers.result?.isError).toBe(true);
    expect(bobMembers.result?.content?.[0]?.text).toContain("403 Forbidden");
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
