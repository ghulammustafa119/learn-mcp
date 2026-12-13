import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNotesStore, type NotesKv } from "../src/notes-store";
import { buildServer } from "../src/server";
import { clearNotes, mcpRequest, realWorker, rpc, type Fetch } from "./rpc";

const store = createNotesStore(env.NOTES);
const newNote = { title: "Secret title", body: "Secret body", kind: "call" as const };
const MISSING = "note_8000000000000_abcd";

type ListResult = {
  resources: { uri: string; name: string; title: string; mimeType: string }[];
  nextCursor?: string;
  cacheScope: string;
  ttlMs: number;
};
type ReadResult = {
  contents: { uri: string; mimeType: string; text: string }[];
  cacheScope: string;
  ttlMs: number;
};

const list = (cursor?: string, target?: Fetch) =>
  rpc<ListResult>("resources/list", cursor === undefined ? {} : { cursor }, target);
const read = (uri: string, target?: Fetch) => rpc<ReadResult>("resources/read", { uri }, target);

function serverOn(kv: NotesKv): Fetch {
  const handler = createMcpHandler(() => buildServer(createNotesStore(kv)));
  return (request, ctx) => handler(request, env, ctx);
}

// The real KV, except for what a test overrides.
function kvWith(overrides: Partial<NotesKv>): NotesKv {
  return {
    get: (key, type) => env.NOTES.get(key, type),
    put: (key, value, options) => env.NOTES.put(key, value, options),
    delete: (key) => env.NOTES.delete(key),
    list: (options) => env.NOTES.list(options),
    ...overrides,
  };
}

const failing = () => Promise.reject(new Error("internal KV detail"));

beforeEach(clearNotes);
afterEach(() => vi.restoreAllMocks());

describe("discovery", () => {
  it("declares list changes and offers the note://{id} template", async () => {
    const discover = await rpc<{ capabilities: { resources: { listChanged: boolean } } }>(
      "server/discover",
    );
    const templates = await rpc<{ resourceTemplates: { uriTemplate: string }[] }>(
      "resources/templates/list",
    );

    expect(discover.result!.capabilities.resources.listChanged).toBe(true);
    expect(templates.result!.resourceTemplates.map((t) => t.uriTemplate)).toEqual(["note://{id}"]);
  });
});

describe("resources/list", () => {
  it("lists each note with its uri, title and type, privately and uncached", async () => {
    const note = await store.createNote({ ...newNote, tags: ["pricing"] });

    const reply = await list();

    expect(reply.result!.resources).toEqual([
      expect.objectContaining({
        uri: `note://${note.id}`,
        name: note.id,
        title: note.title,
        mimeType: "text/plain",
        description: expect.stringContaining("pricing"),
      }),
    ]);
    expect(reply.result!.nextCursor).toBeUndefined();
    expect(reply.result).toMatchObject({ cacheScope: "private", ttlMs: 0 });
  });

  it("walks 120 notes in three pages without duplicates or gaps", async () => {
    let time = Date.UTC(2026, 0, 1);
    const timed = createNotesStore(env.NOTES, () => (time += 1000));
    const created: string[] = [];
    for (let i = 0; i < 120; i++) created.push(`note://${(await timed.createNote(newNote)).id}`);

    const sizes: number[] = [];
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await list(cursor)).result!;
      sizes.push(page.resources.length);
      seen.push(...page.resources.map((resource) => resource.uri));
      cursor = page.nextCursor;
    } while (cursor);

    expect(sizes).toEqual([50, 50, 20]);
    expect(seen).toEqual(created.reverse());
  });

  it.each(["made-up", "", "c_"])("rejects the cursor %j", async (cursor) => {
    const reply = await list(cursor);
    expect(reply.error?.code).toBe(-32602);
  });
});

describe("resources/read", () => {
  it("returns the body of a note created over MCP", async () => {
    const created = await rpc<{ structuredContent: { note: { id: string } } }>("tools/call", {
      name: "create_note",
      arguments: newNote,
    });
    const uri = `note://${created.result!.structuredContent.note.id}`;

    const reply = await read(uri);

    expect(reply.result!.contents).toEqual([{ uri, mimeType: "text/plain", text: "Secret body" }]);
    expect(reply.result).toMatchObject({ cacheScope: "private", ttlMs: 0 });
  });

  it.each([
    `note://${MISSING}`,
    "note://nonsense",
    `note://${MISSING}/extra`,
    `note://${MISSING}?x=1`,
    "other://thing",
  ])("answers %s as not found", async (uri) => {
    const reply = await read(uri);
    expect(reply.error?.code).toBe(-32602);
    expect(reply.result).toBeUndefined();
  });

  it("reports damaged data as an internal error without the stored text", async () => {
    await env.NOTES.put(`notes:${MISSING}`, "{ Secret body");

    const reply = await read(`note://${MISSING}`);

    expect(reply.error?.code).toBe(-32603);
    expect(reply.error?.message).toContain("damaged");
    expect(reply.error?.message).not.toContain("Secret");
  });

  it("hides the details of a KV failure from the client and the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const target = serverOn(kvWith({ get: failing, list: failing }));

    for (const reply of [await read(`note://${MISSING}`, target), await list(undefined, target)]) {
      expect(reply.error?.code).toBe(-32603);
      expect(reply.error?.message).not.toContain("internal KV detail");
    }
    expect(log.mock.calls).toEqual([
      ["resources/read failed: Error"],
      ["resources/list failed: Error"],
    ]);
  });

  it("writes and deletes nothing when listing or reading", async () => {
    const note = await store.createNote(newNote);
    const put = vi.fn(failing);
    const remove = vi.fn(failing);
    const target = serverOn(kvWith({ put, delete: remove }));

    expect((await list(undefined, target)).error).toBeUndefined();
    expect((await read(`note://${note.id}`, target)).error).toBeUndefined();
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("list-changed notification", () => {
  type Message = { method?: string; id?: number };

  // Opens subscriptions/listen on the real Worker and hands out its messages.
  async function listen() {
    const response = await realWorker(
      mcpRequest("subscriptions/listen", { notifications: { resourcesListChanged: true } }, 7),
      createExecutionContext(),
    );
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let pending: ReturnType<typeof reader.read> | undefined;

    // The next message, or undefined if none arrives within the wait.
    async function next(waitMs = 1000): Promise<Message | undefined> {
      for (;;) {
        const line = buffer.match(/^data:(.*)\n/m);
        if (line) {
          buffer = buffer.slice(line.index! + line[0].length);
          return JSON.parse(line[1]);
        }
        pending ??= reader.read();
        const chunk = await Promise.race([
          pending,
          new Promise<undefined>((resolve) => setTimeout(resolve, waitMs)),
        ]);
        if (!chunk || chunk.done) return undefined;
        pending = undefined;
        buffer += chunk.value;
      }
    }
    return { next, close: () => reader.cancel() };
  }

  it("arrives after a create and after a delete, but not after a failed delete", async () => {
    const stream = await listen();
    expect((await stream.next())?.method).toBe("notifications/subscriptions/acknowledged");

    const created = await rpc<{ structuredContent: { note: { id: string } } }>("tools/call", {
      name: "create_note",
      arguments: newNote,
    });
    expect((await stream.next())?.method).toBe("notifications/resources/list_changed");

    await rpc("tools/call", { name: "delete_note", arguments: { id: MISSING } });
    expect(await stream.next(200)).toBeUndefined();

    await rpc("tools/call", {
      name: "delete_note",
      arguments: { id: created.result!.structuredContent.note.id },
    });
    expect((await stream.next())?.method).toBe("notifications/resources/list_changed");
    await stream.close();
  });
});
