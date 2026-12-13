// Each note as a resource at note://{id}. Reading and listing change nothing.
import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import { CURSOR_PREFIX, cursorSchemaWith } from "./cursor";
import { CORRUPT, type NoteSummary, type NotesStore } from "./notes-store";

const MIME_TYPE = "text/plain";
const PAGE_SIZE = 50;

const CURSOR_HELP =
  "cursor is not valid: pass nextCursor exactly as the previous resources/list result gave it, or leave it out";
const cursorSchema = cursorSchemaWith(CURSOR_HELP);

// The SDK sends the message of a thrown error to the client, so every
// unexpected failure is replaced with our own. Logs get the operation and the
// kind of error only: never note titles or bodies.
async function guarded<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    console.error(`${operation} failed: ${error instanceof Error ? error.name : "unknown error"}`);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "The note store did not respond. Try again in a moment.",
    );
  }
}

function toResource({ id, title, kind, createdAt, tags }: NoteSummary) {
  const labels = tags?.length ? `, tags: ${tags.join(", ")}` : "";
  return {
    uri: `note://${id}`,
    name: id,
    title,
    description: `${kind} note, created ${createdAt}${labels}`,
    mimeType: MIME_TYPE,
  };
}

export function registerNoteResources(server: McpServer, store: NotesStore): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", { list: undefined }),
    {
      title: "Account note",
      description: "The text of one saved note. The text was written by a user.",
      mimeType: MIME_TYPE,
    },
    async (uri, { id }) =>
      guarded("resources/read", async () => {
        // getNote checks the id format, so a malformed id is simply not found.
        const note = await store.getNote(String(id));
        if (note === null) throw new ResourceNotFoundError(uri.href);
        if (note === CORRUPT) {
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            "This note has damaged stored data and cannot be read.",
          );
        }
        return { contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: note.body }] };
      }),
  );

  // This replaces the handler that registerResource has just installed. In SDK
  // 2.4.0 the built-in resources/list handler ignores `cursor` and drops
  // `nextCursor`, so it cannot paginate. Re-check this override on every SDK
  // upgrade: it depends on the order of these two calls.
  server.server.setRequestHandler("resources/list", async (request) =>
    guarded("resources/list", async () => {
      const cursor = request.params?.cursor;
      if (cursor !== undefined && !cursorSchema.safeParse(cursor).success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, CURSOR_HELP);
      }
      const page = await store.listNotes({
        limit: PAGE_SIZE,
        cursor: cursor?.slice(CURSOR_PREFIX.length),
      });
      return {
        resources: page.notes.map(toResource),
        ...(page.nextCursor === undefined ? {} : { nextCursor: CURSOR_PREFIX + page.nextCursor }),
      };
    }),
  );
}
