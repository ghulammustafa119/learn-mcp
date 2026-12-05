// DELIBERATELY BAD: a teaching example, compared with create_note in
// ../../COMPARISON.md. Nothing imports this file, so it is never registered and
// never deployed. Do not copy it and do not wire it into the server.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // Mistake: a vague name that uses none of the words a user would say.
    "handle_data",
    {
      // Mistake: no title, no description and no annotations.
      // Mistake: one field that accepts anything. z.any() is used on purpose to
      // show a schema that tells the model nothing and stops nothing.
      inputSchema: z.object({ data: z.any() }),
    },
    async ({ data }) => {
      // Mistake: throws a message that names neither the problem nor a next step.
      if (!data) throw new Error("bad input");
      // Mistake: the caller's text becomes the key, so it can overwrite another
      // entry, and there is no size limit.
      await kv.put(`notes:${data}`, String(data));
      // Mistake: no structured result and no id to use in a follow-up call.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
