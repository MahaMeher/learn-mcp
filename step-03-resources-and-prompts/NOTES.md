Live URL: https://learn-mcp-step-03.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-03` is deployed to Cloudflare Workers with its own KV namespace (`NOTES`), exposes notes as `note://{id}` resources and the `summarize_notes` prompt alongside the four notes tools, passes all Workers runtime tests (`npm test`), and is verified in Claude and ChatGPT (or the MCP Inspector if a client does not show resources/prompts yet).

# Step 03: Resources and Prompts — Notes

## What was built

- Copied the Step 02 notes server into `step-03-resources-and-prompts/` as Worker `learn-mcp-step-03` with its own KV namespace (`NOTES`) and `compatibility_date = "2026-12-11"`.
- Kept all four Zod-validated tools (`list_notes`, `get_note`, `create_note`, `delete_note`) with annotations, `outputSchema`, `structuredContent`, and `AsyncLocalStorage` per-request binding scope.
- Added **resources** via `ResourceTemplate("note://{id}")` so every saved note is listed by `resources/list` as `note://<id>` (`mimeType: "text/plain"`) and readable via `resources/read` (returning a standard `-32602` `ResourceNotFoundError` if missing).
- Declared `capabilities.resources.listChanged: true` on `McpServer` and called `handler.notify.resourcesChanged()` whenever `create_note` or `delete_note` modifies KV.
- Added **one prompt** (`summarize_notes`, with an optional string `tag` argument) that instructs the model to check attached `note://` resources and call `list_notes` / `get_note` while treating note text strictly as untrusted data.

## The three MCP primitives and who controls each

| Primitive | Who chooses / triggers it | Role in this server |
| --- | --- | --- |
| **Tools** (`list_notes`, `get_note`, `create_note`, `delete_note`) | **Model-controlled** — the AI chooses when to call them | Create, list, read, and delete notes on demand; also keeps notes reachable in clients that hide resources/prompts |
| **Resources** (`note://{id}`) | **Application / user-controlled** — the host app or user attaches them | Exposes each saved note at a stable `note://<id>` URI for intentional context attachment |
| **Prompts** (`summarize_notes`) | **User-controlled** — the user picks them (e.g. slash menu) | One-click weekly summary template with an optional `tag` filter |

## Why `subscriptions/listen` notifications only reach open streams on the same handler

`createMcpHandler` uses an in-process `InMemoryServerEventBus` by default (`handler.notify.resourcesChanged()` publishes onto that bus). Because Cloudflare Workers is stateless across isolates and HTTP requests, `notifications/resources/list_changed` only reaches clients that currently hold an open `subscriptions/listen` SSE stream on that exact Worker isolate/handler instance. For this step that is fine: resources are primarily refreshed on demand via `resources/list`, and clients without an open stream simply pick up changes on their next list call (multi-isolate pub/sub would require Durable Objects or an external bus).

### Watch the notification live against `npm run dev`

In Terminal 1, open a `subscriptions/listen` SSE stream (keep it running):

```powershell
curl.exe -N -X POST http://127.0.0.1:8787/mcp `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  -H "MCP-Protocol-Version: 2026-07-28" `
  -H "Mcp-Method: subscriptions/listen" `
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"subscriptions/listen\",\"params\":{\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{}},\"notifications\":{\"resourcesListChanged\":true}}}"
```

In Terminal 2 (while Terminal 1 is open), create a note and watch `notifications/resources/list_changed` appear in Terminal 1:

```powershell
curl.exe -X POST http://127.0.0.1:8787/mcp `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  -H "MCP-Protocol-Version: 2026-07-28" `
  -H "Mcp-Method: tools/call" `
  -H "Mcp-Name: create_note" `
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{}},\"name\":\"create_note\",\"arguments\":{\"title\":\"Lahore Dispatch\",\"text\":\"Check stock levels for Friday delivery.\"}}}"
```

## Why MCP prompts are rarely used today vs Skills over MCP (Step 10)

- **Prompts (Step 3):** User-controlled templates. A human has to notice the prompt in a slash menu, pick it manually, and type its arguments—and many MCP hosts do not surface prompts consistently across web, desktop, and mobile clients.
- **Skills over MCP (Step 10):** Shipped as `skill://` resources, **loaded by the model automatically** when the user's request matches the skill's description. The user does not need to know a slash command exists, the instructions load progressively only when needed (saving context), and the pattern works across any client that can call tools/read skill resources.

## Tool, resource, or prompt? Feature review

| Feature | Primitive | Why it belongs here | Should anything move? |
| --- | --- | --- | --- |
| `create_note`, `delete_note` | **Tool** | Mutates KV state and needs input validation + `destructiveHint` | Keep as tools |
| `list_notes`, `get_note` | **Tool** | Model-controlled retrieval so the assistant can fetch notes autonomously and work across clients that hide resources | Keep as tools for portability |
| `note://{id}` | **Resource template** | Stable, read-only address so a rep or host app can attach a specific note to chat intentionally | Keep as resource template |
| `summarize_notes` | **Prompt** | User-triggered canned weekly summary template with optional `tag` | Keep small here; in Step 10, reusable procedures move to a **Skill over MCP** |

## Client support & verification

- **Live endpoint:** `https://learn-mcp-step-03.learningmcp.workers.dev/mcp`
- **Claude (`claude.png`, `claude_chat_3.png`, `claude_mcp_3.png`):** Connected as custom connector `Learningmcp_3` (read-only tools: `get_note`, `list_notes`; write/delete tools: `create_note`, `delete_note`). Verified calling `create_note` for `"Karachi Foods"` (`0464299d-90f4-4057-9c97-914a9c0cce34`).
- **ChatGPT (`chatgpt.png`, `chatgpt_chat_3.png`, `chatgpt_mcp_3.png`):** Connected as custom MCP plugin `LearningMcp_3` (`1.0.0`). Verified calling `create_note` for `"Lahore Foods"` (`26a95238-1666-4641-9f64-ce501325f0cb`). ChatGPT surfaces the server's tools in chat while resources and prompts are verified via the MCP Inspector below.
- **MCP Inspector (`local_mcp_inspector.png`, `Local_mcp_inspector..png`, `prompts_inspector_3.png`):** Connected to `learn-mcp-step-03` and verified `Templates (1)` (`Sales Rep Note` / `note://{id}`), `resources/list` showing both notes created from Claude and ChatGPT (`URIs (2)`), `resources/read` returning the note text for `note://0464299d-90f4-4057-9c97-914a9c0cce34` and `note://26a95238-1666-4641-9f64-ce501325f0cb`, `completion/complete`, and `prompts/list` / `prompts/get` for `summarize_notes` (`"karachi food"`). Automated tests in [tests/notes.test.ts](tests/notes.test.ts) also verify empty/whitespace `tag` handling and `subscriptions/listen` notifications.

## How to run, test, and deploy

```powershell
cd step-03-resources-and-prompts
npm install
# Dedicated KV namespace for Step 03 (IDs recorded in wrangler.toml):
npx wrangler kv namespace create learn-mcp-step-03-notes
npx wrangler kv namespace create learn-mcp-step-03-notes --preview

npm run typecheck    # generates worker-configuration.d.ts and checks TypeScript 7 (noEmit)
npm test             # runs Vitest inside the Cloudflare Workers runtime
npm run dev          # starts local Worker on http://127.0.0.1:8787 (MCP endpoint: /mcp)
```

Deploy to Cloudflare:

```powershell
npx wrangler login
npm run deploy
```

Deployed live MCP URL: `https://learn-mcp-step-03.learningmcp.workers.dev/mcp`.

## Practice questions

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B 

## Reflection

- Learned:  I learned about the other two MCP primitives: resources and prompts, and how they work alongside tools. I learned how to expose notes as resources using note://{id} and how to create a prompt called summarize_notes with an optional tag argument. I also understood who controls each primitive: the model chooses tools, the app or user chooses resources, and the user chooses prompts.

- Hard: Understanding how resource templates and list-changed notifications work was a little confusing. I also had to understand why prompts are not commonly used nowadays and how skills are different from prompts. Testing resources and prompts across Claude and ChatGPT also helped me understand that both clients may display these features differently.

- Next: Learn more about authentication and authorization in MCP servers, especially how to protect users' notes and make sure only authorized users can access their own data.
