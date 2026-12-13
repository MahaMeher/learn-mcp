Live URL: https://learn-mcp-step-02.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-02` is deployed to Cloudflare Workers at `https://learn-mcp-step-02.learningmcp.workers.dev/mcp`, stores notes in Workers KV (`NOTES`), passes all Workers runtime tests (`npm test`), and all four notes tools (`create_note`, `list_notes`, `get_note`, `delete_note`) work in both Claude and ChatGPT (`claude.png`, `chatgpt.png`, and per-tool screenshots committed).

# Step 02: Designing Good Tools — Notes

## What was built

- Refactored the Step 01 server into a four-tool notes MCP server (`learn-mcp-step-02`) on Cloudflare Workers serving Streamable HTTP at `/mcp` via `createMcpHandler` (`agents/mcp/server`) and `McpServer` (`@modelcontextprotocol/server` v2.4.0).
- Replaced the demo tools with a KV-backed notes toolset bound to `env.NOTES` (`wrangler.toml`):
  - `list_notes` (`readOnlyHint: true`) — lists saved note summaries (`id`, `title`, `updatedAt`) with optional `limit` (1–100) and `cursor` pagination using `kv.list({ prefix: "note:" })` and `Promise.all`.
  - `get_note` (`readOnlyHint: true`) — reads one full note by `id`, returning a recoverable `isError: true` message pointing to `list_notes` when the note is not found.
  - `create_note` (`readOnlyHint: false`, `idempotentHint: false`) — validates `title` (1–200 chars) and `text` (1–5,000 chars) with Zod 4, saves JSON under `note:<id>`, and always returns the generated `id` in both text and `structuredContent`.
  - `delete_note` (`readOnlyHint: false`, `destructiveHint: true`) — permanently removes a note by `id`, returning a recoverable error when the ID does not exist.
- All four tools declare Zod 4 `inputSchema` and `outputSchema` (`z.object(...)`) and return `structuredContent` alongside a concise text summary.
- Included [bad-tool-example.ts](bad-tool-example.ts) contrasting a vague, unconstrained, unannotated tool definition against the production `create_note` design.
- Workers runtime test suite ([tests/notes.test.ts](tests/notes.test.ts) with `@cloudflare/vitest-plugin`) verifying tool registration/annotations/output schemas, full `create_note → list_notes → get_note → delete_note → get_note` CRUD persistence, recoverable error responses, and 10 concurrent `create_note` calls persisting unique IDs to KV.


## Client verification & screenshots

- **Live endpoint:** `https://learn-mcp-step-02.learningmcp.workers.dev/mcp`
- **Claude (`claude.png`, `claude_mcp_2.png`, `create_note_claude.png`, `list_note_claude.png`, `get_note_claude.png`, `delete_note_claude.png`):** Connected as custom connector `Learningmcp_2` showing read-only tools (`get_note`, `list_notes`) and write/delete tools (`create_note`, `delete_note`). Verified creating a note with its returned ID (`79921fdf-2d08-4dc0-b8fa-600bffb370a0`), listing all 5 saved notes, retrieving the note by ID, and deleting a note by ID.
- **ChatGPT (`chatgpt.png`, `chatgpt_mcp_2.png`, `create_note_chatgpt.png`, `list_note_chatgpt.png`, `get_note_chatgpt.png`, `delete_note_chatgpt.png`):** Connected as custom MCP plugin `learningmcp_2` (`1.0.0`, no authorization). Verified creating `"model context protocol"` with returned ID `a3d15310-bb0c-46d1-95b1-8777b9ce00b1`, retrieving it via `get_note`, deleting it via `delete_note`, and confirming via `list_notes` that it was removed.

## How to run, test, and deploy

```powershell
cd step-02-tool-design
npm install
npx wrangler kv namespace create NOTES   # one-time setup; IDs recorded in wrangler.toml
npm run typecheck                        # generates worker-configuration.d.ts and checks TypeScript 7 (noEmit)
npm test                                 # runs Vitest inside the Cloudflare Workers runtime
npm run dev                              # starts local Worker on http://127.0.0.1:8787 (MCP endpoint: /mcp)
```

Deploy to Cloudflare:

```powershell
npx wrangler login
npm run deploy
```

Deployed live MCP URL: `https://learn-mcp-step-02.learningmcp.workers.dev/mcp`.

## Practice questions

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

## Reflection

- Learned: I learned how to deploy the MCP server on Cloudflare and store notes using a Workers KV namespace named NOTES, which is bound to our MCP server. I also learned how to use JSON.stringify() to save note objects as JSON and how to parse them back when retrieving notes. 

- Hard: I faced two issues while implementing the notes tools. First, create_note was saving notes using JSON.stringify(note), but list_notes, get_note, and delete_note were not handling the stored JSON data consistently. Second, in parseNote(value), the condition typeof value !== "object" was causing every note to return null. As a result, whenever the MCP server tried to retrieve notes, it showed "No notes yet." I had to trace these issues and fix the JSON handling and parsing logic to get the tools working correctly.

- Next:  Learn more about MCP resources and prompts, and understand how they work alongside tools and json format.
