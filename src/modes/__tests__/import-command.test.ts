import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { parseArgs } from "@/modes/args.ts";

function parse(...words: string[]) {
  return parseArgs(["bun", "otherside", "import", ...words]);
}

describe("otherside import", () => {
  it("reads each command with its project and options", () => {
    expect(parse("list", "--json")).toEqual({
      kind: "import",
      command: { action: "list", project: null, directory: null, json: true },
    });
    expect(parse("apply", "/work/shop")).toEqual({
      kind: "import",
      command: { action: "apply", project: resolve("/work/shop"), directory: null, json: false },
    });
    expect(parse("preview", "-work-notes", "--directory", "/work/notes")).toEqual({
      kind: "import",
      command: {
        action: "preview",
        project: "-work-notes",
        directory: resolve("/work/notes"),
        json: false,
      },
    });
    expect(parse("move", "/work/old", "/work/new")).toEqual({
      kind: "import",
      command: {
        action: "move",
        project: resolve("/work/old"),
        directory: resolve("/work/new"),
        json: false,
      },
    });
  });

  it("asks for help, and refuses a command it does not know or one missing its project", () => {
    expect(parse()).toEqual({ kind: "import", command: null });
    expect(parse("apply", "--help")).toEqual({ kind: "import", command: null });
    expect(parse("sync")).toMatchObject({ kind: "error", code: 2 });
    expect(parse("undo")).toMatchObject({ kind: "error", code: 2 });
  });
});
