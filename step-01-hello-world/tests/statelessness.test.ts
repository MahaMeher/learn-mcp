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

describe("stateless MCP server in Workers runtime", () => {
  it("gives each concurrent greet call its own name with no shared state", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Step01-User-${i}`);

    const responses = await Promise.all(
      names.map((name, i) =>
        SELF.fetch(
          mcpRequest(i + 1, "tools/call", {
            name: "greet",
            arguments: { name },
          })
        )
      )
    );

    for (let i = 0; i < responses.length; i++) {
      const res = responses[i];
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result?: { content?: Array<{ text?: string }>; isError?: boolean };
      };
      expect(body.result?.isError).not.toBe(true);
      const text = body.result?.content?.[0]?.text ?? "";
      expect(text).toContain(`Hello, ${names[i]}!`);
    }
  });

  it("lists greet and get_time tools with read-only annotations", async () => {
    const res = await SELF.fetch(mcpRequest(1, "tools/list"));
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      result?: {
        tools?: Array<{
          name: string;
          annotations?: { readOnlyHint?: boolean };
        }>;
      };
    };

    const tools = body.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.has("greet")).toBe(true);
    expect(byName.has("get_time")).toBe(true);
    expect(byName.get("greet")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_time")?.annotations?.readOnlyHint).toBe(true);
  });

  it("returns time for a valid IANA timezone and a recoverable error for an invalid one", async () => {
    const validRes = await SELF.fetch(
      mcpRequest(1, "tools/call", {
        name: "get_time",
        arguments: { timezone: "Asia/Karachi" },
      })
    );
    expect(validRes.status).toBe(200);
    const validBody = (await validRes.json()) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean };
    };
    expect(validBody.result?.isError).not.toBe(true);
    expect(validBody.result?.content?.[0]?.text).toContain("Asia/Karachi");

    const invalidRes = await SELF.fetch(
      mcpRequest(2, "tools/call", {
        name: "get_time",
        arguments: { timezone: "Mars/Olympus" },
      })
    );
    expect(invalidRes.status).toBe(200);
    const invalidBody = (await invalidRes.json()) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean };
    };
    expect(invalidBody.result?.isError).toBe(true);
    expect(invalidBody.result?.content?.[0]?.text).toContain("Invalid IANA time zone");
  });

  it("returns 404 for routes other than /mcp", async () => {
    const res = await SELF.fetch(new Request("http://localhost/"));
    expect(res.status).toBe(404);
  });
});
