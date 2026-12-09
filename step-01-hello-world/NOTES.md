Live URL: https://learn-mcp-step-01.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-01` is deployed to Cloudflare Workers at `https://learn-mcp-step-01.learningmcp.workers.dev/mcp`, exposes `greet` and `get_time` at `/mcp`, passes all statelessness tests in the Workers runtime, and works from both Claude and ChatGPT (`claude.png` and `chatgpt.png` committed).

# Step 01: Hello World — Notes

## What was built

- Minimal stateless remote MCP server on Cloudflare Workers (`learn-mcp-step-01`) serving Streamable HTTP at `/mcp` via `createMcpHandler` from `agents/mcp/server` and `McpServer` from `@modelcontextprotocol/server` (v2.4.0).
- Two read-only tools validated with Zod 4:
  - `greet` — takes a required `name` string (1–100 chars) and returns a Stockroom sales assistant greeting.
  - `get_time` — takes an optional IANA `timezone` string (defaults to `UTC`) and returns the formatted current date and time, returning a recoverable `isError: true` message for invalid time zones.
- Workers runtime test suite (`vitest.config.ts` + `tests/statelessness.test.ts` using `@cloudflare/vitest-plugin`) verifying 20 concurrent `greet` calls never share state, `tools/list` returns both tools with read-only annotations, `get_time` handles valid and invalid time zones, and non-`/mcp` paths return `404`.

## Why `McpServer` is created inside the factory (not at module level)

`createMcpHandler` is created once at module scope, while its factory runs on every incoming HTTP request to build a fresh `McpServer` and register the tools. If a single `McpServer` were created once at module level, all concurrent requests handled by the same Cloudflare Worker isolate would share one server/transport state—under concurrent load, one request's transport binding or response context could collide with or fail/leak across another user's call.

## Client verification & screenshots

- **Live endpoint:** `https://learn-mcp-step-01.learningmcp.workers.dev/mcp`
- **Claude (`claude.png`, `claude_mcp.png`):** Connected as custom connector `Learning MCP` with read-only tools `greet` and `get_time` (no sign-in required). Verified in chat that `greet` returned `"Hello, Maha! Welcome to Stockroom's sales assistant."` and `get_time` returned the current time in `Asia/Karachi`.
- **ChatGPT (`chatgpt.png`, `chatgpt_mcp.png`):** Connected as custom MCP plugin `learning_mcp` (`1.0.0`, no authorization). Verified in chat that `greet` returned `"Hello, Maha! Welcome to Stockroom's sales assistant."` and `get_time` returned the current time in `Asia/Karachi`.

## How to run, test, and deploy

```powershell
cd step-01-hello-world
npm install
npm run typecheck    # generates worker-configuration.d.ts and checks TypeScript 7 (noEmit)
npm test             # runs Vitest inside the Cloudflare Workers runtime
npm run dev          # starts local Worker on http://127.0.0.1:8787 (MCP endpoint: /mcp)
```

Test locally with the MCP Inspector (while `npm run dev` is running):

```powershell
npx @modelcontextprotocol/inspector
```

In the Inspector UI, select **Streamable HTTP** and connect to `http://127.0.0.1:8787/mcp`, then list tools and call `greet` and `get_time`.

Deploy to your Cloudflare account:

```powershell
npx wrangler login
npm run deploy
```

Deployed live MCP URL: `https://learn-mcp-step-01.learningmcp.workers.dev/mcp`.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C

## Reflection

- Learned: Got my first hands-on experience with Cloudflare Workers and manually deploying a remote MCP server. Connecting as custom connector in Claude and custom MCP server in ChatGPT was a fun part of this step.

- Hard: Cloudflare was new to me, but I was able to understand the process and complete the deployment without major difficulties. Also learned to fix each typecheck errors one at a time instead of guessing.

- Next: Learn more about MCP server development, testing, and how remote MCP servers work behind the scenes.

