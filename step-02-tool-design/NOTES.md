https://learn-mcp-step-02.ghulammustafa-dev.workers.dev/mcp

# Step 02: Tool design (account notes)

## Done when
An agent can create, list, read and delete notes through four well-described tools, and recovers from errors without help.

## What I built
A Cloudflare Worker MCP server with four tools: `list_notes`, `get_note`, `create_note`, `delete_note`. Notes live in Workers KV, newest first.

## Design choices
- Titles, descriptions and all four annotations are set explicitly on every tool. `list_notes` and `get_note` are read-only; `delete_note` is destructive and idempotent.
- Every tool has an `outputSchema` and returns `structuredContent` plus a text summary.
- Errors are recoverable `isError` results that say what to do next, for example "use list_notes to find ids".
- Pagination uses a `c_`-prefixed cursor; garbage cursors are rejected.
- All storage code is in `src/notes-store.ts`; no note titles or bodies are logged.
- A deliberately bad tool and a side-by-side comparison are in [COMPARISON.md](./COMPARISON.md). It is a design comparison, not a measured result.

## How to run
npm install, `npm run dev` for local, `npm test` for the 61 tests, `npm run deploy` to deploy.

## Test results
- Local and deployed MCP Inspector: 4 tools, validation errors, not-found, cursor errors, pagination checked.
- Claude (Pro, Manual mode): 6 prompts, correct tool every time. See claude.png.
- Prompt 2 in the same chat as Prompt 1 skipped `get_note` because Claude remembered the body; a fresh chat used `list_notes` then `get_note`.
- Prompt "Add a reminder to ..." made Claude create a note AND use its own scheduler; the notes tool choice was still correct.
- ChatGPT (free plan, custom MCP): 3 prompts, correct tool every time. See chatgpt.png.
- ChatGPT added its own follow-up date ("Friday, 18 December") when saving; that is the model, not the server.

## Known limits
- Two notes created in the same millisecond can collide (1 in 65536 chance), and the second overwrites the first.
- Two simultaneous deletes can both report "deleted".
- No auth and no shared store: fake customer data only.
- KV is eventually consistent, so a list right after a write can be briefly stale.
- `compatibility_date` is 2026-12-04, not today, because the installed workerd supports only up to that date.
- Claude may lightly rewrite body text when saving a note.

## Reflection
Learned: I learned that testing with real examples is important because local KV silently accepted an invalid cursor and returned an empty list, which showed me why cursor validation using a prefix and regex matters.
Hard: The hardest part was the MCP Inspector input box issue, where Ctrl+A did not clear the JSON field; I fixed it by refreshing the page with F5 and running the tool again.
Next: I will learn how to expose notes as MCP resources, create reusable prompts, and understand when to use tools, resources, or prompts.
