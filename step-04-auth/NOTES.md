Live URL: https://learn-mcp-step-04.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-04` is deployed to Cloudflare Workers at `https://learn-mcp-step-04.learningmcp.workers.dev/mcp` with its own KV namespace (`learn-mcp-step-04-notes`) and D1 auth database (`learn-mcp-step-04-auth`), protects `/mcp` with Better Auth OAuth 2.1 (`mcp()`, `cimd()`, `jwt()`, `organization()`), isolates every user's notes under `org:<orgId>:user:<userId>:note:<noteId>`, enforces admin-only `list_company_members`, passes all 10 Workers runtime security tests (`npm test`), works via OAuth sign-in in Claude and ChatGPT (`claude_mcp_4.png`, `claude_chat_4.png`, `claude-chat_4-.png`, `chatgpt_mcp_4.png`, `chatgpt_chat_4.png`, `chatgpt_mcp_4-.png`), and has a recorded milestone project defence link.

# Step 04: Adding Authorization with Better Auth and D1 — Notes

## What was built

- Copied Step 03 into `step-04-auth/` as Worker `learn-mcp-step-04` with `compatibility_date = "2026-12-13"`.
- Provisioned dedicated Step 04 resources:
  - Workers KV namespace `learn-mcp-step-04-notes` (binding `NOTES`) for notes storage.
  - Cloudflare D1 database `learn-mcp-step-04-auth` (binding `AUTH_DB`) for Better Auth tables only (`migrations/0001_better_auth.sql`, generated via `npx auth generate`).
- Configured **Better Auth** (`auth.ts`) with:
  - `jwt()` for asymmetric JWKS token signing and verification.
  - `mcp()` from `@better-auth/mcp` as the OAuth 2.1 Authorization Server and RFC 9728 Protected Resource Metadata publisher (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server/api/auth`).
  - `cimd()` from `@better-auth/cimd` with `metadataProfile: "mcp-2026-07-28"` and a Workers-safe `createCimdFetcher` (`cimd-fetch.ts`) that enforces HTTPS/public hosts (`validateClientIdUrl`), refuses all HTTP redirects (`301`, `302`, `303`, `307`, `308`), and lets `304 Not Modified` pass through for `If-None-Match` cache revalidation.
  - `allowDynamicClientRegistration: true` kept only as a fallback for older MCP clients; modern clients (Claude and ChatGPT) prefer CIMD (`https://chatgpt.com/oauth/client.json`, etc., advertised via `client_id_metadata_document_supported: true`).
  - `organization({ creatorRole: "admin" })` plus `databaseHooks` (`user.create.after` and `session.create.before`) so every new user automatically gets a personal company with `admin` role and `activeOrganizationId` set, and `customAccessTokenClaims` embeds `org_id` in the JWT.
- Protected `/mcp` with `requireMcpAuth` (verifying JWT signature, issuer, `aud = <origin>/mcp`, and expiry, returning `401` with RFC 9728 `WWW-Authenticate` when missing/invalid).
- Looked up the caller's live membership role in D1 `member` on every `/mcp` request, rejecting removed users with `403`.
- Scoped all KV note keys and `note://{id}` resources to `org:<orgId>:user:<userId>:note:<noteId>` using the verified token's `sub` and `org_id` (never tool arguments).
- Added admin-only `list_company_members` tool returning a clear `403 Forbidden` tool error for non-admin members.
- Added Worker-hosted `/login` (Sign In / Create Account) and `/consent` (Allow / Deny) HTML pages (`pages.ts`).

## Client registration: CIMD vs DCR

- **Client ID Metadata Documents (CIMD):** Preferred by MCP `2026-07-28` and used by modern clients such as ChatGPT (`https://chatgpt.com/oauth/client.json`). The client's `client_id` is an HTTPS URL whose JSON metadata is fetched and validated with no pre-registration database writes per client.
- **Dynamic Client Registration (DCR):** Deprecated in MCP `2026-07-28` (`allowDynamicClientRegistration: true` kept only as fallback at `/api/auth/oauth2/register`) for older clients and local test harnesses.

## Security review & Enterprise-Managed Authorization

- **Token audience & issuer:** `requireMcpAuth` validates both `iss` and `aud` (`<origin>/mcp`), stopping tokens minted for any other service from being accepted.
- **Tenant & role integrity:** `userId` and `orgId` come strictly from the verified JWT (`sub` and `org_id`), and `role` is queried fresh from D1 on every request so a demoted or removed member loses access immediately.
- **CIMD SSRF & redirect protection:** `createCimdFetcher` rejects non-HTTPS and private/loopback hosts (`validateClientIdUrl`), caps response size at 64 KiB, refuses `301`/`302`/`303`/`307`/`308` redirects, and preserves `304 Not Modified`.
- **SSO vs Enterprise-Managed Authorization (theory note):** `@better-auth/sso` lets a company's staff sign in interactively with their corporate OIDC/SAML IdP during the OAuth flow. Enterprise-Managed Authorization goes further: an IT admin authorizes the connector once in the IdP (e.g., Okta), and the IdP issues an ID-JAG pass that the auth server validates (IdP JWKS, issuer, audience, expiry, user/org mapping) and exchanges for an access token with no per-user consent screen.

## How to run, test, and deploy

```powershell
cd step-04-auth
npm install
npx auth generate --config auth.ts --output migrations/0001_better_auth.sql --yes
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
npm run typecheck
npm test
npm run dev          # local Worker on http://127.0.0.1:8787
```

Before deploying to Cloudflare, set your production `BETTER_AUTH_SECRET` secret (and deploy):

```powershell
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Client verification & screenshots

- **Live endpoint:** `https://learn-mcp-step-04.learningmcp.workers.dev/mcp`
- **Claude (`claude_mcp_4.png`, `claude_chat_4.png`, `claude-chat_4-.png`):** Connected custom connector `LearningMcp_4` with `Authorization: Sign-in required`, read-only tools (`get_note`, `list_company_members`, `list_notes`), and write/delete tools (`create_note`, `delete_note`). Signed in via Better Auth OAuth and verified `create_note` (`"Karachi Foods Q1"`, id `75cfbd54-5c58-41af-b1a7-8e6ddfef26c6`), `list_notes` (also showing the note created from ChatGPT under the same authenticated user, id `47ba5c0b-3d67-47ca-8506-951f2b1fbfbb`), `get_note`, and admin-only `list_company_members` (`Maha (mahameherrr@gmail.com), role: admin`).
- **ChatGPT (`chatgpt_mcp_4.png`, `chatgpt_chat_4.png`, `chatgpt_mcp_4-.png`):** Connected custom plugin `LearningMcp_4` (`1.0.0`) with connected OAuth account `mahameherrr@gmail.com` (`Primary`). Verified `create_note` (`"Karachi Foods Q1"`, id `47ba5c0b-3d67-47ca-8506-951f2b1fbfbb`), `list_notes`, `get_note`, and `list_company_members` (returning `Maha`, `role: admin`, User ID `FHsa9PKl47prQsJWgukx6OVAENI4vlSc`).

## Project defence (Milestone — Step 04)

- **Defence video link:** https://drive.google.com/file/d/1gKTmRCHci9Zj0WepqhdNq8wfxrr61Fox/view?usp=sharing

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A

## Reflection

- Learned: I learned how to protect an MCP server using OAuth and Better Auth, and how Cloudflare D1 is used to store users, sessions and authentication data. I also learned how the server identifies the user through a verified token and id. One important thing I learned was how to keep each user's notes separate by using the company ID and user ID in the KV keys (tenant isolation). I also understood why a shared API key is not enough when multiple users are accessing the same server.

- Hard: The challenging part for me was understanding how the OAuth sign-in process actually works between the MCP server and clients like Claude and ChatGPT. There were many new things to understand, such as tokens, authorization metadata, Better Auth configuration, D1 migrations and user roles. Keeping company data separate was another important concept because we cannot simply trust the company ID sent by the model. It must come from the verified token. I needed to understand these concepts step by step instead of just adding a login page.

- Next: Learn how to work with relational databases, database relationships and normal forms. I also want to understand how to move business data from KV to a proper database.
