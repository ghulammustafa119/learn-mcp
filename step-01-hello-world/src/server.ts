import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools";

// Builds a brand-new McpServer. The handler in index.ts calls this once per
// request, so nothing about one request can leak into another. Keep it a plain
// function that returns a new instance every time: never cache the server in
// a module-level variable.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });
  registerTools(server);
  return server;
}
