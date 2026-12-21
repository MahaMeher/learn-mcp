import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { fetchClientMetadataResource } from "./cimd-fetch";

export type AuthEnv = {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
};

type MembershipRow = {
  organizationId: string;
  role: string;
};

const MCP_SCOPES = ["openid", "profile", "email", "offline_access", "mcp:tools"];

function slugifyCompany(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = crypto.randomUUID().slice(0, 6);
  return `${base || "company"}-${suffix}`;
}

export async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name?: string | null; email: string }
): Promise<MembershipRow> {
  const existing = await db
    .prepare(
      `SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1`
    )
    .bind(user.id)
    .first<MembershipRow>();

  if (existing) return existing;

  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const label = user.name?.trim() || user.email.split("@")[0] || "Personal";
  const orgName = `${label}'s Company`;
  const slug = slugifyCompany(label);
  const now = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
      )
      .bind(orgId, orgName, slug, now),
    db
      .prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
      )
      .bind(memberId, orgId, user.id, "admin", now),
  ]);

  return { organizationId: orgId, role: "admin" };
}

export async function getUserMembership(
  db: D1Database,
  userId: string,
  organizationId?: string
): Promise<MembershipRow | null> {
  if (organizationId) {
    return db
      .prepare(
        `SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1`
      )
      .bind(userId, organizationId)
      .first<MembershipRow>();
  }

  return db
    .prepare(
      `SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1`
    )
    .bind(userId)
    .first<MembershipRow>();
}

function normalizeBaseUrl(rawUrl: string | undefined): string {
  const fallback = "http://127.0.0.1:8787";
  const candidate = rawUrl?.trim() || fallback;
  return candidate.endsWith("/") ? candidate.slice(0, -1) : candidate;
}

export function createAuth(env: AuthEnv, requestOrigin?: string) {
  const baseURL = normalizeBaseUrl(requestOrigin || env.BETTER_AUTH_URL);
  const mcpResource = `${baseURL}/mcp`;

  const db = new Kysely({
    dialect: new D1Dialect({ database: env.AUTH_DB }),
  });

  return betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [baseURL, "http://127.0.0.1:8787", "http://localhost:8787"],
    database: {
      db,
      type: "sqlite",
    },
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensurePersonalOrganization(env.AUTH_DB, {
              id: user.id,
              name: user.name,
              email: user.email,
            });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const membership = await getUserMembership(env.AUTH_DB, session.userId);
            return {
              data: {
                ...session,
                activeOrganizationId: membership?.organizationId ?? null,
              },
            };
          },
        },
      },
    },
    plugins: [
      organization({
        creatorRole: "admin",
      }),
      jwt(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: mcpResource,
        scopes: MCP_SCOPES,
        // Keep Dynamic Client Registration enabled only as fallback for older
        // MCP clients; modern clients (Claude/ChatGPT) use CIMD.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        postLogin: {
          page: "/login",
          consentReferenceId: async ({ session, user }) => {
            const active =
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : undefined;
            if (active) return active;
            const membership = await getUserMembership(env.AUTH_DB, user.id);
            return membership?.organizationId;
          },
          shouldRedirect: () => false,
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};
          const membership = await getUserMembership(
            env.AUTH_DB,
            user.id,
            referenceId
          );
          if (!membership) return {};
          return {
            org_id: membership.organizationId,
          };
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

// Used by Better Auth CLI (`npx auth generate --config auth.ts ...`) to
// inspect the schema without a live D1 binding at CLI time.
const cliEmptyD1Statement = {
  bind() {
    return this;
  },
  all: async () => ({ results: [], success: true, meta: {} }),
  raw: async () => [],
  first: async () => null,
  run: async () => ({ results: [], success: true, meta: {} }),
};

const cliEmptyD1 = {
  prepare: () => cliEmptyD1Statement,
  batch: async () => [],
  exec: async () => ({ count: 0, duration: 0 }),
  dump: async () => new ArrayBuffer(0),
} as unknown as D1Database;

export const auth = createAuth({
  AUTH_DB: cliEmptyD1,
  BETTER_AUTH_SECRET: "cli-schema-generation-placeholder-secret-0123456789",
  BETTER_AUTH_URL: "http://127.0.0.1:8787",
});
