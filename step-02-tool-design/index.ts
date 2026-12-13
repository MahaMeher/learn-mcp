import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

type Env = {
  NOTES: KVNamespace;
};

// Request-scoped storage for Worker bindings so concurrent requests never share
// mutable module-level state.
const envStorage = new AsyncLocalStorage<Env>();

// Keys in Workers KV look like "note:<id>". Prefixing keeps note keys from
// colliding with anything else stored in the same KV namespace.
const NOTE_KEY_PREFIX = "note:";

type Note = {
  id: string;
  title: string;
  text: string;
  createdAt: string;
  updatedAt: string;
};

const noteSchema = z.object({
  id: z.string(),
  title: z.string(),
  text: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const noteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
});

const listNotesOutputSchema = z.object({
  count: z.number().int().nonnegative(),
  notes: z.array(noteSummarySchema),
  nextCursor: z.string().nullable(),
});

const deleteNoteOutputSchema = z.object({
  id: z.string(),
  deleted: z.boolean(),
  title: z.string(),
});

function nowIso(): string {
  return new Date().toISOString();
}

function getNotesKv(): KVNamespace | undefined {
  return envStorage.getStore()?.NOTES;
}

function kvUnavailableResult() {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: "Notes storage is not available right now. Try again in a moment.",
      },
    ],
  };
}

// KV returns a raw JSON string unless "json" is requested; accept either a
// JSON string or a parsed object and validate every field before returning.
function parseNote(value: unknown): Note | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  const parsed = noteSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export const handler = createMcpHandler(
  () => {
    const server = new McpServer({
      name: "learn-mcp-step-02",
      version: "1.0.0",
    });

    server.registerTool(
      "list_notes",
      {
        title: "List Notes",
        description:
          "List saved notes for Stockroom's sales reps with each note's id, title, and last-updated time. Use this when the user asks to see their notes or when you need a note's id before calling get_note or delete_note.",
        inputSchema: z.object({
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .optional()
            .describe("Maximum number of notes to return (1-100). Defaults to 20."),
          cursor: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Optional pagination cursor returned by a previous list_notes call."),
        }),
        outputSchema: listNotesOutputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ limit = 20, cursor }) => {
        const kv = getNotesKv();
        if (!kv) return kvUnavailableResult();

        const listing = await kv.list({
          prefix: NOTE_KEY_PREFIX,
          limit,
          ...(cursor ? { cursor } : {}),
        });

        const rawValues = await Promise.all(
          listing.keys.map((entry) => kv.get(entry.name, "json"))
        );

        const notes: Note[] = [];
        for (const raw of rawValues) {
          const note = parseNote(raw);
          if (note) notes.push(note);
        }

        notes.sort((a, b) =>
          b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0
        );

        const nextCursor = listing.list_complete ? null : listing.cursor;
        const lines = notes.length
          ? notes.map((n) => `- id: ${n.id} | ${n.title} | updated ${n.updatedAt}`).join("\n")
          : "No notes yet. Create one with create_note.";

        return {
          content: [{ type: "text", text: lines }],
          structuredContent: {
            count: notes.length,
            notes: notes.map((n) => ({
              id: n.id,
              title: n.title,
              updatedAt: n.updatedAt,
            })),
            nextCursor,
          },
        };
      }
    );

    server.registerTool(
      "get_note",
      {
        title: "Get Note",
        description:
          "Read one existing note in full by its id. If you do not know the note's id yet, call list_notes first to look up the matching id.",
        inputSchema: z.object({
          id: z
            .string()
            .trim()
            .min(1)
            .max(128)
            .describe(
              "The id of the note to read, as returned by create_note or list_notes."
            ),
        }),
        outputSchema: noteSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ id }) => {
        const kv = getNotesKv();
        if (!kv) return kvUnavailableResult();

        const raw = await kv.get(`${NOTE_KEY_PREFIX}${id}`, "json");
        const note = parseNote(raw);
        if (!note) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `No note found with id "${id}". Call list_notes to see existing notes and their ids.`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Note "${note.title}" (id: ${note.id}, updated ${note.updatedAt}):\n${note.text}`,
            },
          ],
          structuredContent: note,
        };
      }
    );

    server.registerTool(
      "create_note",
      {
        title: "Create Note",
        description:
          "Save a new note for Stockroom's sales reps, e.g. 'Called Ali at Karachi Foods, wants a price list on Friday'. Use this when the user wants to write something down or remember it. Always tell the user the returned note id in your reply so they can read or delete the note later.",
        inputSchema: z.object({
          title: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .describe("Short note title, up to 200 characters."),
          text: z
            .string()
            .trim()
            .min(1)
            .max(5000)
            .describe("The note's body, up to 5,000 characters."),
        }),
        outputSchema: noteSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ title, text }) => {
        const kv = getNotesKv();
        if (!kv) return kvUnavailableResult();

        const id = crypto.randomUUID();
        const createdAt = nowIso();
        const note: Note = { id, title, text, createdAt, updatedAt: createdAt };

        await kv.put(`${NOTE_KEY_PREFIX}${id}`, JSON.stringify(note));

        const output = noteSchema.parse(note);

        return {
          content: [
            {
              type: "text",
              text: `Saved note "${title}" with id "${id}" at ${createdAt}.`,
            },
          ],
          structuredContent: output,
        };
      }
    );

    server.registerTool(
      "delete_note",
      {
        title: "Delete Note",
        description:
          "Permanently delete one note by its id. Use this only when the user explicitly asks to remove a note. If you do not know the note's id yet, call list_notes first. This cannot be undone.",
        inputSchema: z.object({
          id: z
            .string()
            .trim()
            .min(1)
            .max(128)
            .describe(
              "The id of the note to delete, as returned by create_note or list_notes."
            ),
        }),
        outputSchema: deleteNoteOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ id }) => {
        const kv = getNotesKv();
        if (!kv) return kvUnavailableResult();

        const raw = await kv.get(`${NOTE_KEY_PREFIX}${id}`, "json");
        const note = parseNote(raw);
        if (!note) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `No note found with id "${id}", so nothing was deleted. Call list_notes to see existing notes and their ids.`,
              },
            ],
          };
        }

        await kv.delete(`${NOTE_KEY_PREFIX}${id}`);

        return {
          content: [
            {
              type: "text",
              text: `Deleted note "${note.title}" (id: ${id}).`,
            },
          ],
          structuredContent: { id, deleted: true, title: note.title },
        };
      }
    );

    return server;
  },
  { route: "/mcp" }
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return envStorage.run(env, () => handler(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
