import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../index";

const PROTOCOL_VERSION = "2026-07-28";

function mcpRequest(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal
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
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    signal,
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

async function callRpc<T>(
  id: number,
  method: string,
  params: Record<string, unknown> = {}
): Promise<{ status: number; result?: T; error?: { code: number; message: string } }> {
  const res = await SELF.fetch(mcpRequest(id, method, params));
  const body = (await res.json()) as {
    result?: T;
    error?: { code: number; message: string };
  };
  return { status: res.status, result: body.result, error: body.error };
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
  const res = await callRpc<{
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: unknown;
  }>(num, "tools/call", { name, arguments: arguments_ });
  return {
    status: res.status,
    isError: res.result?.isError,
    content: res.result?.content,
    structuredContent: res.result?.structuredContent,
  };
}

describe("step-03 notes server (tools, resources, and prompt)", () => {
  it("registers the four notes tools with annotations and output schemas", async () => {
    const res = await callRpc<{
      tools?: Array<{
        name: string;
        outputSchema?: unknown;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      }>;
    }>(1, "tools/list");

    expect(res.status).toBe(200);
    const byName = new Map((res.result?.tools ?? []).map((t) => [t.name, t]));
    expect(byName.has("list_notes")).toBe(true);
    expect(byName.has("get_note")).toBe(true);
    expect(byName.has("create_note")).toBe(true);
    expect(byName.has("delete_note")).toBe(true);
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("create_note")?.outputSchema).toBeDefined();
  });

  it("exposes the note://{id} resource template, lists notes as resources, and reads them back", async () => {
    const templates = await callRpc<{
      resourceTemplates?: Array<{ uriTemplate: string; name: string; mimeType?: string }>;
    }>(2, "resources/templates/list");

    expect(templates.status).toBe(200);
    expect(
      (templates.result?.resourceTemplates ?? []).some(
        (t) => t.uriTemplate === "note://{id}"
      )
    ).toBe(true);

    const created = await callTool(3, "create_note", {
      title: "Karachi Foods Q4",
      text: "Ali requested updated distributor pricing by Friday.",
    });
    expect(created.isError).not.toBe(true);
    const createdNote = created.structuredContent as { id: string; title: string };
    const expectedUri = `note://${createdNote.id}`;

    const listed = await callRpc<{
      resources?: Array<{ uri: string; name: string; title?: string; mimeType?: string }>;
    }>(4, "resources/list");
    expect(listed.status).toBe(200);
    const match = (listed.result?.resources ?? []).find((r) => r.uri === expectedUri);
    expect(match).toBeDefined();
    expect(match?.title).toBe("Karachi Foods Q4");
    expect(match?.mimeType).toBe("text/plain");

    const readBack = await callRpc<{
      contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
    }>(5, "resources/read", { uri: expectedUri });
    expect(readBack.status).toBe(200);
    expect(readBack.result?.contents?.[0]?.uri).toBe(expectedUri);
    expect(readBack.result?.contents?.[0]?.text).toContain(
      "Ali requested updated distributor pricing by Friday."
    );

    const missing = await callRpc(6, "resources/read", { uri: "note://missing-id" });
    expect(missing.error?.code).toBe(-32602);
    expect(missing.error?.message).toContain("note://missing-id");

    const deleted = await callTool(7, "delete_note", { id: createdNote.id });
    expect(deleted.isError).not.toBe(true);
  });

  it("registers summarize_notes prompt with optional tag argument", async () => {
    const listRes = await callRpc<{
      prompts?: Array<{
        name: string;
        arguments?: Array<{ name: string; required?: boolean }>;
      }>;
    }>(10, "prompts/list");

    expect(listRes.status).toBe(200);
    const summarize = (listRes.result?.prompts ?? []).find(
      (p) => p.name === "summarize_notes"
    );
    expect(summarize).toBeDefined();
    expect(summarize?.arguments?.some((a) => a.name === "tag" && !a.required)).toBe(
      true
    );

    const defaultPrompt = await callRpc<{
      messages?: Array<{ role: string; content: { type: string; text?: string } }>;
    }>(11, "prompts/get", { name: "summarize_notes" });
    expect(defaultPrompt.status).toBe(200);
    const defaultText = defaultPrompt.result?.messages?.[0]?.content?.text ?? "";
    expect(defaultText).toContain("list_notes");
    expect(defaultText).toContain("note://");

    const emptyTagPrompt = await callRpc<{
      messages?: Array<{ role: string; content: { type: string; text?: string } }>;
    }>(12, "prompts/get", { name: "summarize_notes", arguments: { tag: "   " } });
    expect(emptyTagPrompt.status).toBe(200);
    expect(emptyTagPrompt.result?.messages?.[0]?.content?.text).toContain(
      "Cover all recent notes."
    );

    const taggedPrompt = await callRpc<{
      messages?: Array<{ role: string; content: { type: string; text?: string } }>;
    }>(13, "prompts/get", { name: "summarize_notes", arguments: { tag: "pricing" } });
    expect(taggedPrompt.status).toBe(200);
    expect(taggedPrompt.result?.messages?.[0]?.content?.text).toContain("pricing");
  });

  it("emits notifications/resources/list_changed on subscriptions/listen when a note is created", async () => {
    const ac = new AbortController();
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;

    const listenRes = await worker.fetch(
      mcpRequest(
        20,
        "subscriptions/listen",
        { notifications: { resourcesListChanged: true } },
        ac.signal
      ),
      env,
      ctx
    );

    expect(listenRes.status).toBe(200);
    expect(listenRes.headers.get("content-type")).toContain("text/event-stream");
    expect(listenRes.body).not.toBeNull();

    const reader = listenRes.body!.getReader();
    const decoder = new TextDecoder();

    // First frame is the subscription acknowledgement
    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value);
    expect(firstText).toContain("notifications/subscriptions/acknowledged");
    expect(firstText).toContain("resourcesListChanged");

    // Mutate notes while the stream is open on the same handler
    const createRes = await worker.fetch(
      mcpRequest(21, "tools/call", {
        name: "create_note",
        arguments: {
          title: "Notify check",
          text: "Should emit resources/list_changed.",
        },
      }),
      env,
      ctx
    );
    expect(createRes.status).toBe(200);
    const createBody = (await createRes.json()) as {
      result?: { isError?: boolean; structuredContent?: { id: string } };
    };
    expect(createBody.result?.isError).not.toBe(true);
    const createdId = createBody.result!.structuredContent!.id;

    let collected = "";
    for (let i = 0; i < 5 && !collected.includes("notifications/resources/list_changed"); i++) {
      const next = await reader.read();
      if (next.done) break;
      collected += decoder.decode(next.value);
    }
    expect(collected).toContain("notifications/resources/list_changed");

    ac.abort();
    await reader.cancel().catch(() => {});

    await callTool(22, "delete_note", { id: createdId });
  });

  it("statelessness: 10 concurrent create_note calls get unique ids and persist", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `Step03-User-${i}`);
    const responses = await Promise.all(
      names.map((name, i) =>
        callTool(i + 30, "create_note", { title: name, text: `Note for ${name}` })
      )
    );

    const ids = responses.map((r) => {
      expect(r.status).toBe(200);
      expect(r.isError).not.toBe(true);
      return (r.structuredContent as { id: string }).id;
    });
    expect(new Set(ids).size).toBe(ids.length);

    const listed = await callTool(50, "list_notes", { limit: 50 });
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
