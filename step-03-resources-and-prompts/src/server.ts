import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createNotesStore, type NotesStore } from "./notes-store";
import { registerNotePrompts } from "./prompts";
import { registerNoteResources } from "./resources";
import { registerTools } from "./tools";

/** Builds a server around any notes store, so tests can pass a failing one. */
export function buildServer(store: NotesStore, onNotesChanged?: () => void): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });
  registerTools(server, store, onNotesChanged);
  registerNoteResources(server, store);
  registerNotePrompts(server);
  return server;
}

// Builds a brand-new McpServer. The handler in index.ts calls this once per
// request, so nothing about one request can leak into another. Keep it a plain
// function that returns a new instance every time: never cache the server in
// a module-level variable. The notes themselves live in KV.
//
// The handler does not pass `env` to this factory, so the binding is read from
// "cloudflare:workers". The factory's own argument is deliberately ignored.
export function createServer(onNotesChanged?: () => void): McpServer {
  return buildServer(createNotesStore(env.NOTES), onNotesChanged);
}
