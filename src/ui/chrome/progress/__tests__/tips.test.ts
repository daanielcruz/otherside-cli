import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as commands from "@/commands/index.ts";
import { tipAt } from "../index.ts";

afterEach(() => {
  spyOn(commands, "listCompletions").mockRestore();
});

describe("turn tips", () => {
  test("never name a plugin command or an MCP server prompt", () => {
    spyOn(commands, "listCompletions").mockReturnValue([
      { name: "vercel:deploy", kind: "skill", description: "Plugin command" },
      { name: "docs:search", kind: "instant", description: "Prompt from the docs server" },
      { name: "remote", kind: "instant", description: "manage remote sessions" },
    ]);
    const shown = new Set(Array.from({ length: 50 }, (_, index) => tipAt(index)));
    expect([...shown]).toEqual(["/remote — manage remote sessions"]);
  });

  test("show nothing when only namespaced commands exist", () => {
    spyOn(commands, "listCompletions").mockReturnValue([
      { name: "vercel:deploy", kind: "skill", description: "Plugin command" },
    ]);
    expect(tipAt(0)).toBe("");
  });
});
