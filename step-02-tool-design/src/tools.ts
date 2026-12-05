import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Every tool of this server is registered here, so index.ts stays small.
export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person. Use it when the user asks to greet, welcome or say hello to someone by name.",
      inputSchema: z.object({
        // Length limit keeps the input small and stops a huge string from
        // being echoed back into the model's context.
        name: z
          .string()
          .trim()
          .min(1, "name must not be empty")
          .max(50, "name must be at most 50 characters")
          .describe("The person's name, for example 'Ayesha'."),
      }),
      // Read-only and harmless: it changes nothing and talks to nothing.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Pass an IANA timezone name such as 'Asia/Karachi' or 'America/New_York' to get the time there. If no timezone is given, UTC is used.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1, "timezone must not be empty")
          .max(64, "timezone must be at most 64 characters")
          .optional()
          .describe(
            "Optional IANA timezone name, for example 'Asia/Karachi'. Defaults to 'UTC'.",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // Not idempotent in the strict sense: the answer changes every second.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      let formatted: string;
      try {
        // Intl throws a RangeError for a name it does not know.
        formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A readable error result, not a crash: the model can read this
        // message, fix the timezone and call the tool again.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${zone}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `${formatted} (${zone})` }],
        structuredContent: { timezone: zone, formatted, utc: now.toISOString() },
      };
    },
  );
}
