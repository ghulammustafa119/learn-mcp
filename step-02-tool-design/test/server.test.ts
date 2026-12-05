import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";

describe("createServer", () => {
  it("returns a new McpServer instance on every call", () => {
    const first = createServer();
    const second = createServer();

    expect(first).toBeInstanceOf(McpServer);
    expect(second).toBeInstanceOf(McpServer);
    // toBe compares identity: two calls must never hand back the same object.
    expect(first).not.toBe(second);
  });
});
