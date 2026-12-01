import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The handler itself is created once, when the Worker starts. For every
// request it calls createServer, which builds a fresh McpServer. Nothing about
// a request is kept between calls, so any copy of the Worker can answer any
// request.
const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
