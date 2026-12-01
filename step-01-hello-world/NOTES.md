# Step 01 notes: Hello World MCP server

**Live MCP URL:** https://learn-mcp-step-01.ghulammustafa-dev.workers.dev/mcp

## What this is

A remote MCP server on Cloudflare Workers with two tools, `greet` and `get_time`. It uses `createMcpHandler` from `agents/mcp/server` (not `McpAgent`) and a fresh `McpServer` for every request, so the server is stateless.

Files: `src/index.ts` (the Worker and handler), `src/server.ts` (`createServer`), `src/tools.ts` (the two tools), `test/` (Vitest tests).

## How to run, test and deploy

Run everything from inside `step-01-hello-world/`.

```bash
npm install
npm run dev          # local Worker (wrangler dev), MCP endpoint at /mcp
npm test             # Vitest tests in the Workers runtime (2 files, 12 tests)
npm run typecheck    # wrangler types && tsc
npx wrangler login   # once, opens the browser
npm run deploy       # wrangler deploy, publishes the public URL above
```

To try it in the MCP Inspector (against the local server or the live URL):

```bash
npx @modelcontextprotocol/inspector --server-url <url>/mcp --transport http --protocol-era modern
```

## What was tested

- **Automated:** `npm test` passes (12 tests): tool list, `greet` (normal, 50 characters accepted, 51 rejected, empty or spaces rejected), `get_time` (default UTC, Asia/Karachi, unknown timezone returns an error result, empty timezone rejected), a header/body mismatch (HTTP 400, JSON-RPC error -32020), 20 concurrent calls, and the identity test below. `npm run typecheck` passes.
- **MCP Inspector, local:** `greet` and `get_time` work, and `structuredContent` shows up without an `outputSchema`.
- **MCP Inspector, live URL, `--protocol-era modern`:** connected as MCP 2026-07-28.
- **Claude (claude.ai / Claude Desktop):** `greet` and `get_time` both ran against the deployed server. The screenshot is `claude.png`.

## Stateless experiment

I wanted to know what goes wrong if the `McpServer` is created once at module level and shared, instead of once per request. I tried it in a temporary copy outside the repo (the real code was not touched, and the copy was deleted afterwards).

- With a shared server, all 11 tests (at that time) still passed. My first concurrent test did **not** catch the problem.
- The shared server broke only when two requests **overlapped**, which needs a tool that `await`s something. After I added a 50 ms delay to a tool in the copy, the 20-concurrent test failed: 1 call returned 200 and 19 returned 500 (`-32603 Internal server error`).
- I suspect the cause is the `agents` guard that refuses to give one server instance to two requests at once, but I did not see the guard's message in the 500 body, so this is likely, not proven.
- Lesson: "20 concurrent calls pass" only shows statelessness when the tools actually take time. Our two tools finish instantly, so that test alone is weak.

## The identity test (`test/server.test.ts`)

`createServer` lives in `src/server.ts` and `src/index.ts` imports it. The test calls `createServer()` twice and checks that the two results are different `McpServer` objects.

**It catches:** a `createServer` that returns a cached, shared instance (I confirmed it fails in a temporary copy with a shared instance).

**It does not catch:**
- A shared instance created in `src/index.ts` itself, for example `const server = createServer()` at module level and passed to the handler. `createServer` would still return new objects when the test calls it.
- Other state kept between requests, such as a module-level variable or cache a tool writes to.
- Anything about real concurrency with slow tools. That needs a test with a tool that awaits.

## Notes on the tools used

- **Inspector default era:** the MCP Inspector uses the **legacy** protocol era by default (it shows MCP 2025-11-25 and a LEGACY badge). To test the 2026-07-28 behaviour, pass `--protocol-era modern`. The server answered correctly in both.
- On the first legacy connect, the Inspector showed errors for `resources/list` and `prompts/list`. They went away after a refresh. I did not investigate further. My guess is that this server registers no resources or prompts, but I did not verify that.
- **Claude Code tab:** I built this step in the **Claude Code tab** of Claude Desktop, not in a Claude project thread as the bootcamp suggests.

## Security: no auth in this step

There is **no authentication**. Anyone who knows the URL can call `greet` and `get_time`. Both tools are read-only and harmless, and auth is added in step 04. The URL is public, so it should not be shared without a reason.

## ChatGPT

**Not tested yet.** I have the ChatGPT free plan and do not know if it can connect to a custom MCP server. I raised the question as a GitHub issue and am waiting for an answer. So `chatgpt.png` does not exist yet, and the ChatGPT item in the checklist is open.
