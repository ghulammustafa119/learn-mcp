import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createNotesStore, type Note, type NoteSummary } from "../src/notes-store";
import { clearNotes, rpc } from "./rpc";

const store = createNotesStore(env.NOTES);
const base = { title: "Ali, Karachi Foods", body: "Wants a price list.", kind: "call" as const };

type ToolResult = {
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: { note?: Note; notes?: NoteSummary[] };
};

const callTool = (name: string, args: Record<string, unknown>) =>
  rpc<ToolResult>("tools/call", { name, arguments: args });

beforeEach(clearNotes);

describe("tags in the store", () => {
  it("keeps tags on the note and in the list summary", async () => {
    const note = await store.createNote({ ...base, tags: ["pricing", "q4-2026"] });

    expect(note.tags).toEqual(["pricing", "q4-2026"]);
    expect(await store.getNote(note.id)).toEqual(note);
    expect((await store.listNotes({ limit: 10 })).notes[0].tags).toEqual(["pricing", "q4-2026"]);
  });

  it("stores no tags field for no tags or an empty list", async () => {
    for (const note of [await store.createNote(base), await store.createNote({ ...base, tags: [] })]) {
      expect(note).not.toHaveProperty("tags");
      expect(await env.NOTES.get(`notes:${note.id}`, "text")).not.toContain("tags");
    }
    for (const summary of (await store.listNotes({ limit: 10 })).notes) {
      expect(summary).not.toHaveProperty("tags");
    }
  });

  it("still reads a note saved before tags existed", async () => {
    const id = "note_8000000000000_abcd";
    const createdAt = "2026-01-01T00:00:00.000Z";
    const old = { id, ...base, createdAt };
    await env.NOTES.put(`notes:${id}`, JSON.stringify(old), {
      metadata: { title: base.title, kind: base.kind, createdAt },
    });

    expect(await store.getNote(id)).toEqual(old);
    expect((await store.listNotes({ limit: 10 })).notes).toHaveLength(1);
  });

  it.each([
    ["six tags", ["a", "b", "c", "d", "e", "f"]],
    ["a repeated tag", ["a", "a"]],
    ["upper case", ["Pricing"]],
    ["21 characters", ["a".repeat(21)]],
    ["a leading hyphen", ["-a"]],
    ["a space", ["two words"]],
    ["an empty tag", [""]],
  ])("rejects %s and writes nothing", async (_label, tags) => {
    await expect(store.createNote({ ...base, tags })).rejects.toThrow();
    expect((await env.NOTES.list()).keys).toHaveLength(0);
  });

  it("fits the largest title and tags into KV metadata", async () => {
    const tags = [1, 2, 3, 4, 5].map((i) => `${i}`.padEnd(20, "x"));
    for (const title of ["😀".repeat(100), "a" + "\u0001".repeat(98) + "a"]) {
      const note = await store.createNote({ ...base, title, tags });
      expect(await store.getNote(note.id)).toEqual(note);
    }
  });
});

describe("tags over MCP", () => {
  it("accepts tags in create_note and returns them from list_notes and get_note", async () => {
    const created = await callTool("create_note", { ...base, tags: ["pricing"] });
    const note = created.result!.structuredContent!.note!;

    const listed = await callTool("list_notes", {});
    const read = await callTool("get_note", { id: note.id });

    expect(note.tags).toEqual(["pricing"]);
    expect(listed.result!.structuredContent!.notes![0].tags).toEqual(["pricing"]);
    expect(read.result!.structuredContent!.note!.tags).toEqual(["pricing"]);
  });

  it("answers a bad tag with a recoverable error and saves nothing", async () => {
    const reply = await callTool("create_note", { ...base, tags: ["NOT OK"] });

    expect(reply.result!.isError).toBe(true);
    expect(reply.result!.content[0].text).toContain("each tag must be");
    expect((await env.NOTES.list()).keys).toHaveLength(0);
  });

  it("mentions tags in the three tool descriptions", async () => {
    const reply = await rpc<{ tools: { name: string; description: string }[] }>("tools/list");
    for (const name of ["create_note", "list_notes", "get_note"]) {
      expect(reply.result!.tools.find((tool) => tool.name === name)!.description).toContain("tags");
    }
  });
});
