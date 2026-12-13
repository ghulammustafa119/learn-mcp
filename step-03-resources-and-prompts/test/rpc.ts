// MCP 2026-07-28 request helpers for the step 3 tests, in the same shape as the
// ones in mcp.test.ts.
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "TestClient", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export type Fetch = (
  request: Request<unknown, IncomingRequestCfProperties>,
  ctx: ExecutionContext,
) => Response | Promise<Response>;

export const realWorker: Fetch = (request, ctx) => worker.fetch!(request, env, ctx);

export function mcpRequest(method: string, params: Record<string, unknown>, id = 1) {
  const name = params.name ?? params.uri;
  return new IncomingRequest("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(typeof name === "string" ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
}

export type Reply<T> = { result?: T; error?: { code: number; message: string; data?: unknown } };

export async function rpc<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  target: Fetch = realWorker,
): Promise<Reply<T>> {
  const ctx = createExecutionContext();
  const response = await target(mcpRequest(method, params), ctx);
  await waitOnExecutionContext(ctx);
  const text = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(text);
  const messages = text.split("\n").filter((line) => line.startsWith("data:"));
  return JSON.parse(messages[messages.length - 1].slice(5));
}

export async function clearNotes() {
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({ cursor });
    await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}
