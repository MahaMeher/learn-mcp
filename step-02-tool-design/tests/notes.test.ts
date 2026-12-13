import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

function mcpRequest(
  id: number,
  method: string,
  params: Record<string, unknown> = {}
): Request {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }

  return new Request("http://localhost/mcp", {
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
  num: number,
  name: string,
  arguments_: Record<string, unknown>
): Promise<{
  status: number;
  isError?: boolean;
  content?: Array<{ text?: string }>;
  structuredContent?: unknown;
}> {
  const res = await SELF.fetch(
    mcpRequest(num, "tools/call", { name, arguments: arguments_ })
  );
  const body = (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ text?: string }>;
      structuredContent?: unknown;
    };
  };
  return {
    status: res.status,
    isError: body.result?.isError,
    content: body.result?.content,
    structuredContent: body.result?.structuredContent,
  };
}

describe("notes MCP server in Workers runtime", () => {
  it("registers list_notes, get_note, create_note, delete_note with annotations and output schemas", async () => {
    const res = await SELF.fetch(mcpRequest(1, "tools/list"));
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      result?: {
        tools?: Array<{
          name: string;
          outputSchema?: unknown;
          annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        }>;
      };
    };

    const tools = body.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.has("list_notes")).toBe(true);
    expect(byName.has("get_note")).toBe(true);
    expect(byName.has("create_note")).toBe(true);
    expect(byName.has("delete_note")).toBe(true);
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("create_note")?.outputSchema).toBeDefined();
    expect(byName.get("get_note")?.outputSchema).toBeDefined();
    expect(byName.get("list_notes")?.outputSchema).toBeDefined();
    expect(byName.get("delete_note")?.outputSchema).toBeDefined();
  });

  it("creates, lists, gets, and deletes a note end-to-end", async () => {
    const created = await callTool(2, "create_note", {
      title: "Karachi Foods call",
      text: "Called Ali at Karachi Foods, wants a price list on Friday.",
    });

    expect(created.status).toBe(200);
    expect(created.isError).not.toBe(true);
    const createdData = created.structuredContent as {
      id: string;
      title: string;
      text: string;
      createdAt: string;
      updatedAt: string;
    };
    expect(createdData.id).toBeDefined();
    expect(createdData.title).toBe("Karachi Foods call");
    expect(created.content?.[0]?.text).toContain(createdData.id);

    const listed = await callTool(3, "list_notes", { limit: 20 });
    expect(listed.status).toBe(200);
    expect(listed.isError).not.toBe(true);
    const listedData = listed.structuredContent as {
      count: number;
      notes: Array<{ id: string; title: string; updatedAt: string }>;
      nextCursor: string | null;
    };
    expect(listedData.notes.some((n) => n.id === createdData.id)).toBe(true);
    expect(listed.content?.[0]?.text).toContain(createdData.id);

    const fetched = await callTool(4, "get_note", { id: createdData.id });
    expect(fetched.status).toBe(200);
    expect(fetched.isError).not.toBe(true);
    const fetchedData = fetched.structuredContent as {
      id: string;
      title: string;
      text: string;
    };
    expect(fetchedData.id).toBe(createdData.id);
    expect(fetchedData.text).toContain("Karachi Foods");

    const deleted = await callTool(5, "delete_note", { id: createdData.id });
    expect(deleted.status).toBe(200);
    expect(deleted.isError).not.toBe(true);
    expect((deleted.structuredContent as { deleted: boolean }).deleted).toBe(true);

    const afterDelete = await callTool(6, "get_note", { id: createdData.id });
    expect(afterDelete.status).toBe(200);
    expect(afterDelete.isError).toBe(true);
  });

  it("get_note returns isError with a recoverable message when note not found", async () => {
    const result = await callTool(7, "get_note", { id: "nonexistent-id" });

    expect(result.status).toBe(200);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain('No note found with id "nonexistent-id"');
    expect(result.content?.[0]?.text).toContain("list_notes");
  });

  it("delete_note returns isError with a recoverable message when note not found", async () => {
    const result = await callTool(8, "delete_note", { id: "non-existent" });

    expect(result.status).toBe(200);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("No note found with id");
    expect(result.content?.[0]?.text).toContain("nothing was deleted");
  });

  it("statelessness: 10 concurrent create_note calls all get unique ids and persist to KV", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `Step02-User-${i}`);

    const responses = await Promise.all(
      names.map((name, i) =>
        callTool(i + 10, "create_note", { title: name, text: `Note for ${name}` })
      )
    );

    const ids: string[] = [];
    for (const result of responses) {
      expect(result.status).toBe(200);
      expect(result.isError).not.toBe(true);
      const id = (result.structuredContent as { id: string })?.id;
      expect(id).toBeDefined();
      ids.push(id);
    }
    expect(new Set(ids).size).toBe(ids.length);

    const listed = await callTool(30, "list_notes", { limit: 50 });
    expect(listed.isError).not.toBe(true);
    const listedIds = new Set(
      ((listed.structuredContent as { notes: Array<{ id: string }> })?.notes ?? []).map(
        (n) => n.id
      )
    );
    for (const id of ids) {
      expect(listedIds.has(id)).toBe(true);
    }
  });
});
