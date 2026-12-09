import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Handler is created ONCE at module level when the Worker starts.
// For every request, the factory builds a FRESH McpServer with tools registered.
// Nothing from a request may live in module scope — that would break statelessness.
export const handler = createMcpHandler(
  () => {
    const server = new McpServer({
      name: "learn-mcp-step-01",
      version: "1.0.0",
    });

    server.registerTool(
      "greet",
      {
        title: "Greet",
        description:
          "Says hello to a person by name for Stockroom's sales assistant. Use when the user asks to greet or say hello to someone.",
        inputSchema: z.object({
          name: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .describe("The person's name to greet."),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ name }) => {
        return {
          content: [
            {
              type: "text",
              text: `Hello, ${name}! Welcome to Stockroom's sales assistant.`,
            },
          ],
        };
      }
    );

    server.registerTool(
      "get_time",
      {
        title: "Get Time",
        description:
          "MANDATORY: When the user asks for the current time, current date, today's date, or date and time in any timezone or in an optional IANA time zone (defaults to UTC), invoke this tool. Do not answer using your internal knowledge or another time source. Always return the complete date and time.",
        inputSchema: z.object({
          timezone: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe(
              "Optional IANA time zone, e.g. 'Asia/Karachi' or 'America/New_York'. Defaults to UTC."
            ),
        }),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ timezone }) => {
        const tz = timezone ?? "UTC";
        try {
          const formatter = new Intl.DateTimeFormat("en-US", {
            timeZone: tz,
            dateStyle: "full",
            timeStyle: "long",
          });
          return {
            content: [
              {
                type: "text",
                text: `Current time in ${tz}: ${formatter.format(new Date())}`,
              },
            ],
          };
        } catch {
          // Return a recoverable tool error instead of throwing on invalid IANA zones.
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Invalid IANA time zone "${tz}". Try a standard identifier such as "UTC", "Asia/Karachi", or "America/New_York".`,
              },
            ],
          };
        }
      }
    );

    return server;
  },
  { route: "/mcp" }
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
