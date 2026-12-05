import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

// Request shape taken from the MCP 2026-07-28 Streamable HTTP spec:
// every call is its own POST, with the protocol version and client details
// carried in `params._meta` and mirrored into HTTP headers.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "TestClient", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type JsonRpc = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, string>;
    tools?: { name: string; inputSchema: { properties: Record<string, { maxLength?: number }> } }[];
  };
  error?: { code: number; message: string };
};

type Reply = { status: number; body: JsonRpc };

// The server may answer with one JSON object or with an SSE stream (the spec
// allows both), so read either and return the final JSON-RPC message.
async function readJsonRpc(response: Response): Promise<JsonRpc> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const messages = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as JsonRpc);
    return messages[messages.length - 1];
  }
  return JSON.parse(text) as JsonRpc;
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  options: { id?: number; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const body = {
    jsonrpc: "2.0",
    id: options.id ?? 1,
    method,
    params: { ...params, _meta: META },
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
    ...options.headers,
  };
  const request = new IncomingRequest("http://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch!(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: await readJsonRpc(response) };
}

const callTool = (name: string, args: Record<string, unknown>, id = 1) =>
  rpc("tools/call", { name, arguments: args }, { id });

const text = (reply: Reply) => reply.body.result?.content?.[0]?.text ?? "";

describe("tools/list", () => {
  it("lists greet and get_time, and greet's schema limits name to 50 characters", async () => {
    const reply = await rpc("tools/list", {});
    expect(reply.status).toBe(200);
    const tools = reply.body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_time", "greet"]);
    const greet = tools.find((tool) => tool.name === "greet");
    expect(greet?.inputSchema.properties.name.maxLength).toBe(50);
  });
});

describe("greet", () => {
  it("greets a person and returns structured content", async () => {
    const reply = await callTool("greet", { name: "Ayesha" });
    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBeFalsy();
    expect(text(reply)).toBe("Hello, Ayesha! Welcome to Stockroom.");
    expect(reply.body.result?.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Welcome to Stockroom.",
    });
  });

  it("accepts a name of exactly 50 characters", async () => {
    const name = "a".repeat(50);
    const reply = await callTool("greet", { name });
    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBeFalsy();
    expect(text(reply)).toContain(name);
  });

  it("rejects a name of 51 characters with a clear error", async () => {
    const reply = await callTool("greet", { name: "a".repeat(51) });
    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBe(true);
    expect(text(reply)).toContain("name must be at most 50 characters");
  });

  it("rejects an empty name and a name of only spaces", async () => {
    for (const name of ["", "   "]) {
      const reply = await callTool("greet", { name });
      expect(reply.status).toBe(200);
      expect(reply.body.result?.isError).toBe(true);
      expect(text(reply)).toContain("name must not be empty");
    }
  });
});

describe("get_time", () => {
  it("uses UTC when no timezone is given", async () => {
    const reply = await callTool("get_time", {});
    expect(reply.body.result?.isError).toBeFalsy();
    expect(reply.body.result?.structuredContent?.timezone).toBe("UTC");
    expect(reply.body.result?.structuredContent?.utc).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("returns the time in Asia/Karachi", async () => {
    const reply = await callTool("get_time", { timezone: "Asia/Karachi" });
    expect(reply.body.result?.isError).toBeFalsy();
    expect(reply.body.result?.structuredContent?.timezone).toBe("Asia/Karachi");
    expect(text(reply)).toContain("(Asia/Karachi)");
  });

  it("returns a readable error result for an unknown timezone, without crashing", async () => {
    const reply = await callTool("get_time", { timezone: "Mars/Base" });
    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBe(true);
    expect(text(reply)).toContain('Unknown timezone "Mars/Base"');
  });

  it("rejects an empty timezone with a clear error", async () => {
    const reply = await callTool("get_time", { timezone: "" });
    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBe(true);
    expect(text(reply)).toContain("timezone must not be empty");
  });
});

describe("protocol checks", () => {
  it("rejects a request whose Mcp-Name header does not match the body (400, -32020)", async () => {
    const reply = await rpc(
      "tools/call",
      { name: "greet", arguments: { name: "Ayesha" } },
      { headers: { "Mcp-Name": "get_time" } },
    );
    expect(reply.status).toBe(400);
    expect(reply.body.error?.code).toBe(-32020);
  });
});

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person${String(i).padStart(2, "0")}`);
    const replies = await Promise.all(names.map((name, i) => callTool("greet", { name }, i + 1)));

    replies.forEach((reply, i) => {
      expect(reply.status).toBe(200);
      expect(reply.body.id).toBe(i + 1);
      expect(text(reply)).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });
});
