import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { createNotesStore, type NotesKv } from "../src/notes-store";
import { buildServer } from "../src/server";

// Request shape taken from the MCP 2026-07-28 Streamable HTTP spec:
// every call is its own POST, with the protocol version and client details
// carried in `params._meta` and mirrored into HTTP headers.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "TestClient", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type Property = {
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  enum?: string[];
  pattern?: string;
};

type ToolInfo = {
  name: string;
  title?: string;
  annotations?: Record<string, boolean>;
  inputSchema: { properties: Record<string, Property>; required?: string[] };
  outputSchema?: object;
};

type NoteData = { id: string; title: string; body: string; kind: string; createdAt: string };

type JsonRpc = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: {
      note?: NoteData;
      notes?: NoteData[];
      count?: number;
      hasMore?: boolean;
      nextCursor?: string;
      deleted?: boolean;
      id?: string;
      title?: string;
    };
    tools?: ToolInfo[];
  };
  error?: { code: number; message: string };
};

type Reply = { status: number; body: JsonRpc };

type Fetch = (request: Request<unknown, IncomingRequestCfProperties>, ctx: ExecutionContext) => Response | Promise<Response>;

const realWorker: Fetch = (request, ctx) => worker.fetch!(request, env, ctx);

// The same protocol path as the real Worker, but over a KV we control.
function serverOn(kv: NotesKv): Fetch {
  const handler = createMcpHandler(() => buildServer(createNotesStore(kv)));
  return (request, ctx) => handler(request, env, ctx);
}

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
  options: { id?: number; headers?: Record<string, string>; target?: Fetch } = {},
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
  const response = await (options.target ?? realWorker)(request, ctx);
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: await readJsonRpc(response) };
}

const callTool = (
  name: string,
  args: Record<string, unknown>,
  options: { id?: number; target?: Fetch } = {},
) => rpc("tools/call", { name, arguments: args }, options);

const text = (reply: Reply) => reply.body.result?.content?.[0]?.text ?? "";
const data = (reply: Reply) => reply.body.result?.structuredContent ?? {};

function expectOk(reply: Reply) {
  expect(reply.status).toBe(200);
  expect(reply.body.error).toBeUndefined();
  expect(reply.body.result?.isError, text(reply)).toBeFalsy();
}

// A recoverable error: an ordinary result marked isError, not a protocol error.
function expectToolError(reply: Reply, ...fragments: string[]) {
  expect(reply.status).toBe(200);
  expect(reply.body.error).toBeUndefined();
  expect(reply.body.result?.isError).toBe(true);
  for (const fragment of fragments) expect(text(reply)).toContain(fragment);
}

async function createNote(title: string, body = "body text"): Promise<NoteData> {
  const reply = await callTool("create_note", { title, body });
  expectOk(reply);
  return data(reply).note!;
}

const storedKeys = async () => (await env.NOTES.list()).keys.map((key) => key.name);

// Test files run one at a time (see vitest.config.ts), and every test starts
// with an empty local KV, so no test depends on another one's data.
beforeEach(async () => {
  await Promise.all((await storedKeys()).map((name) => env.NOTES.delete(name)));
});

const UNKNOWN_ID = "note_0000000000000_0000";

describe("tools/list", () => {
  async function listTools() {
    const reply = await rpc("tools/list", {});
    expect(reply.status).toBe(200);
    const tools = reply.body.result?.tools ?? [];
    return { tools, byName: Object.fromEntries(tools.map((tool) => [tool.name, tool])) };
  }

  it("shows exactly the four notes tools, each with a title and all four annotations", async () => {
    const { tools, byName } = await listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);
    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeDefined();
    }
    const hints = (readOnly: boolean, destructive: boolean, idempotent: boolean) => ({
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: idempotent,
      openWorldHint: false,
    });
    expect(byName.list_notes.annotations).toEqual(hints(true, false, true));
    expect(byName.get_note.annotations).toEqual(hints(true, false, true));
    expect(byName.create_note.annotations).toEqual(hints(false, false, false));
    expect(byName.delete_note.annotations).toEqual(hints(false, true, true));
  });

  it("puts the input limits into the schemas the model reads", async () => {
    const { byName } = await listTools();
    const list = byName.list_notes.inputSchema.properties;
    expect(list.limit).toMatchObject({ minimum: 1, maximum: 50, default: 20 });
    expect(list.cursor).toMatchObject({ minLength: 1, maxLength: 512 });

    const create = byName.create_note.inputSchema;
    expect(create.properties.title).toMatchObject({ minLength: 1, maxLength: 100 });
    expect(create.properties.body).toMatchObject({ minLength: 1, maxLength: 2000 });
    expect(create.properties.kind).toMatchObject({
      enum: ["call", "meeting", "task", "other"],
      default: "other",
    });
    expect(create.required?.sort()).toEqual(["body", "title"]);

    for (const name of ["get_note", "delete_note"]) {
      expect(byName[name].inputSchema.properties.id.pattern).toBe("^note_\\d{13}_[0-9a-f]{4}$");
    }
  });
});

describe("a note's life across separate requests", () => {
  it("is created, read, listed, deleted and then not found", async () => {
    const created = await callTool("create_note", {
      title: "Call with Ali, Karachi Foods",
      body: "Wants a price list on Friday.",
      kind: "call",
    });
    expectOk(created);
    const note = data(created).note!;
    expect(text(created)).toBe(`Created note ${note.id}: "Call with Ali, Karachi Foods"`);

    // The note is in the real NOTES binding, outside the Worker's memory.
    expect(JSON.parse((await env.NOTES.get(`notes:${note.id}`))!)).toEqual(note);

    const read = await callTool("get_note", { id: note.id });
    expectOk(read);
    expect(data(read).note).toEqual(note);
    // The user's text is returned in the body field, not in our sentence.
    expect(text(read)).not.toContain("price list");
    expect(JSON.parse(read.body.result!.content![1].text).note.body).toBe(note.body);

    const listed = await callTool("list_notes", {});
    expectOk(listed);
    expect(data(listed)).toMatchObject({ count: 1, hasMore: false });
    expect(data(listed).notes![0]).toEqual({
      id: note.id,
      title: note.title,
      kind: "call",
      createdAt: note.createdAt,
    });
    expect(text(listed)).toContain("count is the number on this page, not the total");

    const deleted = await callTool("delete_note", { id: note.id });
    expectOk(deleted);
    expect(data(deleted)).toEqual({ deleted: true, id: note.id, title: note.title });

    expectToolError(
      await callTool("get_note", { id: note.id }),
      `Note "${note.id}" not found. Use list_notes to see valid ids.`,
    );
    expect(text(await callTool("list_notes", {}))).toBe("No notes yet. Use create_note to add one.");
  });

  it("sees a note written straight into the NOTES binding", async () => {
    const note = {
      id: "note_0000000000001_abcd",
      title: "Written by the test",
      body: "b",
      kind: "task",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await env.NOTES.put(`notes:${note.id}`, JSON.stringify(note), {
      metadata: { title: note.title, kind: note.kind, createdAt: note.createdAt },
    });

    expect(data(await callTool("get_note", { id: note.id })).note).toEqual(note);
    expect(data(await callTool("list_notes", {})).count).toBe(1);
  });

  it("uses the kind 'other' when none is given", async () => {
    expect((await createNote("No kind")).kind).toBe("other");
  });
});

describe("input errors", () => {
  it("accepts a title of 100 and a body of 2000 characters", async () => {
    const note = await createNote("t".repeat(100), "b".repeat(2000));
    expect(note.title).toHaveLength(100);
    expect(note.body).toHaveLength(2000);
  });

  it.each([
    [{ title: "SECRETMARK".repeat(11), body: "b" }, "title must be at most 100 characters"],
    [{ title: "t", body: "SECRETMARK".repeat(201) }, "body must be at most 2000 characters"],
    [{ title: "   ", body: "b" }, "title must not be empty"],
    [{ title: "t", body: "" }, "body must not be empty"],
    [{ body: "b" }, "title is required text"],
    [{ title: "t", body: "b", kind: "email" }, "kind must be call, meeting, task or other"],
  ])("rejects bad create_note input (case %#) and writes nothing", async (args, message) => {
    const reply = await callTool("create_note", args);
    expectToolError(reply, message);
    expect(text(reply)).not.toContain("SECRETMARK");
    expect(await storedKeys()).toEqual([]);
  });

  it.each([0, 51, 2.5])("rejects the limit %s", async (limit) => {
    expectToolError(await callTool("list_notes", { limit }), "limit must be a whole number from 1 to 50");
  });

  it.each(["get_note", "delete_note"])("%s rejects a wrongly formed id", async (name) => {
    for (const args of [{ id: "abc" }, { id: "../secret" }, {}]) {
      expectToolError(await callTool(name, args), "id must look like", "use list_notes");
    }
  });

  it("reports an unknown id", async () => {
    expectToolError(
      await callTool("get_note", { id: UNKNOWN_ID }),
      `Note "${UNKNOWN_ID}" not found. Use list_notes to see valid ids.`,
    );
    expectToolError(
      await callTool("delete_note", { id: UNKNOWN_ID }),
      `Note "${UNKNOWN_ID}" not found. Nothing was deleted. Use list_notes to see valid ids.`,
    );
  });

  it.each(["", "page2", "c_", `c_${"x".repeat(511)}`])("rejects the bad cursor (case %#)", async (cursor) => {
    expectToolError(await callTool("list_notes", { cursor }), "cursor is not valid");
  });
});

// A fake KV where every operation fails, or does what a test asks.
function fakeKv(overrides: Partial<NotesKv> = {}): NotesKv {
  const fail = async () => {
    throw new Error("INTERNAL-DETAIL kv exploded");
  };
  return { get: fail, put: fail, delete: fail, list: fail, ...overrides };
}

describe("KV failures", () => {
  it.each([
    ["list_notes", {}, "call list_notes without a cursor"],
    ["list_notes", { cursor: "c_rejected-by-kv" }, "call list_notes without a cursor"],
    ["get_note", { id: UNKNOWN_ID }, "Try again"],
    ["create_note", { title: "t", body: "b" }, "Check list_notes before trying again"],
    ["delete_note", { id: UNKNOWN_ID }, "Use get_note to check"],
  ])("%s answers with a recoverable error (case %#)", async (name, args, nextStep) => {
    const reply = await callTool(name, args, { target: serverOn(fakeKv()) });
    expectToolError(reply, "Could not", nextStep);
    expect(text(reply)).not.toContain("INTERNAL-DETAIL");
  });
});

describe("damaged stored data", () => {
  it.each(["not json {", JSON.stringify({ title: "only a title" })])(
    "get_note and delete_note report it and delete nothing (case %#)",
    async (stored) => {
      await env.NOTES.put(`notes:${UNKNOWN_ID}`, stored);

      expectToolError(await callTool("get_note", { id: UNKNOWN_ID }), "damaged stored data", "list_notes");
      expectToolError(await callTool("delete_note", { id: UNKNOWN_ID }), "Nothing was deleted");
      expect(await storedKeys()).toEqual([`notes:${UNKNOWN_ID}`]);
    },
  );

  it("list_notes leaves out a key with a bad id and says so", async () => {
    const good = await createNote("Good one");
    await env.NOTES.put("notes:bad-key", "x", {
      metadata: { title: "Bad key", kind: "other", createdAt: "2026-01-01T00:00:00.000Z" },
    });

    const reply = await callTool("list_notes", {});
    expectOk(reply);
    expect(data(reply).notes!.map((note) => note.id)).toEqual([good.id]);
    expect(text(reply)).toContain("1 stored entry(ies) could not be read");
  });
});

describe("pagination", () => {
  it("walks 25 notes with limit 10 in three pages, without duplicates or gaps", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push((await createNote(`Note ${i}`)).id);

    const seen: string[] = [];
    const counts: number[] = [];
    let cursor: string | undefined;
    do {
      const reply = await callTool("list_notes", { limit: 10, cursor });
      expectOk(reply);
      const page = data(reply);
      counts.push(page.count!);
      seen.push(...page.notes!.map((note) => note.id));
      cursor = page.nextCursor;
      expect(page.hasMore).toBe(cursor !== undefined);
      if (cursor) expect(text(reply)).toContain(`call again with cursor ${cursor}`);
    } while (cursor && counts.length < 5);

    expect(counts).toEqual([10, 10, 5]);
    expect(seen.sort()).toEqual(ids.sort());
  });

  it("explains an empty page that has more to come", async () => {
    const target = serverOn(
      fakeKv({ list: async () => ({ list_complete: false, cursor: "abc", keys: [] }) }),
    );
    const reply = await callTool("list_notes", {}, { target });

    expectOk(reply);
    expect(text(reply)).toBe("No notes on this page, more may follow; call again with cursor c_abc");
    expect(data(reply)).toEqual({ notes: [], count: 0, hasMore: true, nextCursor: "c_abc" });
  });

  it("says 'No more notes.' for a complete empty page after a cursor", async () => {
    const seen: (string | undefined)[] = [];
    const target = serverOn(
      fakeKv({
        list: async (options) => {
          seen.push(options.cursor);
          return { list_complete: true, keys: [] };
        },
      }),
    );
    const reply = await callTool("list_notes", { cursor: "c_abc" }, { target });

    expect(text(reply)).toBe("No more notes.");
    // Our prefix is removed again before the cursor goes back to KV.
    expect(seen).toEqual(["abc"]);
  });
});

describe("protocol checks", () => {
  it("rejects a request whose Mcp-Name header does not match the body (400, -32020)", async () => {
    const reply = await rpc(
      "tools/call",
      { name: "list_notes", arguments: {} },
      { headers: { "Mcp-Name": "get_note" } },
    );
    expect(reply.status).toBe(400);
    expect(reply.body.error?.code).toBe(-32020);
  });
});

describe("stateless server", () => {
  it("answers 20 concurrent get_note calls, each with its own note", async () => {
    const notes: NoteData[] = [];
    for (let i = 0; i < 20; i++) notes.push(await createNote(`Concurrent ${i}`));

    const replies = await Promise.all(
      notes.map((note, i) => callTool("get_note", { id: note.id }, { id: i + 1 })),
    );

    replies.forEach((reply, i) => {
      expectOk(reply);
      expect(reply.body.id).toBe(i + 1);
      expect(data(reply).note).toEqual(notes[i]);
    });
  });
});
