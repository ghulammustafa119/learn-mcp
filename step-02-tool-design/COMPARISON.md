# A bad tool and a good tool, side by side

This compares a deliberately bad tool, `handle_data` ([src/bad-example/bad-notes-tool.ts](src/bad-example/bad-notes-tool.ts)), with the real `create_note` ([src/tools.ts](src/tools.ts)). Both are meant to save a note.

**This is a design comparison, not a measured result.** The bad tool is not registered or deployed, and no model was tested against it. The "likely" rows are expectations based on what each tool tells the model.

| | Bad: `handle_data` | Good: `create_note` |
|---|---|---|
| **Name** | Vague: it does not say "note" or "create". | Says the action and the object, in words a user would use. |
| **Description** | None. | Says what it does (saves a new note), warns that every call makes a new one, and says what it does not do and which tools to use instead. |
| **Input schema** | One `data` field that accepts anything. No limits. | `title` (1 to 100 characters), `body` (1 to 2000 characters) and `kind` (`call`, `meeting`, `task`, `other`, default `other`), each described. |
| **Annotations** | None, so the MCP defaults apply: not read-only, possibly destructive, not idempotent, open world. | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`. |
| **Output** | The text `ok`. No id, no structured result. | A summary with the new id, plus the whole note as structured content and as JSON text. |
| **Errors** | Throws `bad input`. The SDK turns this into an error result, but the message gives no next step. A KV failure would pass its internal message to the client. | Error results that name the problem and the next step. KV failures get our own message, without internal details. |
| **Storage safety** | The caller's text becomes the KV key, so it can overwrite an entry. | The server generates the key. The caller never chooses it. |
| **What the model is likely to do** | Overlook the tool, call it for the wrong thing, guess what `data` should hold, or be unable to refer to the note it just saved. | Pick it when asked to save or record a note, fill the fields correctly, and use the returned id in a follow-up call. |

## Why the good version should be called correctly more often

- **The model never reads the code.** It chooses from the name, the description and the schema. `handle_data` gives it almost nothing to choose with.
- **Some clients search tools by words.** The step's README notes that claude.ai, among others, loads tools on demand by matching the user's words. "Save a note" matches `create_note` far better than `handle_data`.
- **A tight schema stops bad calls early.** The model sees the required fields and limits before it calls, and gets a specific message if it gets one wrong.
- **Siblings are told apart.** The description points to `list_notes` and `get_note` for reading, which lowers the chance of creating a note when the user only wanted to see one.
- **Hosts can set permissions sensibly.** With honest hints, a client can tell an additive write from a deletion. Without them it has to assume the worst. Hints are not a security control.

## How this could be measured

Register each version on a separate local server, send the same set of user requests several times to the same model, and count how often it picks the tool and sends valid arguments. That has not been done here.

## Sources

- [MCP schema, ToolAnnotations](https://modelcontextprotocol.io/specification/2026-07-28/schema): the default values of the hints.
- [MCP: Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools): structured output, and annotations as untrusted hints.
