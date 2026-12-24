import { describe, expect, test } from "bun:test";
import { splitShellCommands } from "@/kernel/std/proc/shell-prefix.ts";
import {
  parseArgumentNames,
  splitArguments,
  substituteArguments,
  substituteArgumentsAroundCommands,
} from "../arguments.ts";

describe("filling a command's argument placeholders", () => {
  test("$ARGUMENTS is the whole argument string, every time it appears", () => {
    expect(substituteArguments("Tidy: $ARGUMENTS. Again: $ARGUMENTS", "keep it short")).toBe(
      "Tidy: keep it short. Again: keep it short",
    );
  });

  test("$ARGUMENTS[N] and $N are single words, counted from zero", () => {
    expect(substituteArguments("$ARGUMENTS[0] then $1 then $2", "a b c")).toBe("a then b then c");
  });

  test("quotes keep words together as one argument", () => {
    expect(substituteArguments("[$0] [$1]", `"hello world" 'it''s'`)).toBe("[hello world] [its]");
  });

  test("a position past the last word stays as written", () => {
    expect(substituteArguments("$ARGUMENTS[3] and $3: $0", "only")).toBe(
      "$ARGUMENTS[3] and $3: only",
    );
  });

  test("a frontmatter name stands for its position", () => {
    expect(
      substituteArguments("from $source to $target", "main release", ["source", "target"]),
    ).toBe("from main to release");
  });

  test("a longer name is never claimed by a shorter one it starts with", () => {
    expect(substituteArguments("$file / $filename", "a.ts b.ts", ["file", "filename"])).toBe(
      "a.ts / b.ts",
    );
  });

  test("a backslash keeps a placeholder literal", () => {
    expect(substituteArguments("use \\$ARGUMENTS or \\$1 here: $ARGUMENTS", "x y")).toBe(
      "use $ARGUMENTS or $1 here: x y",
    );
  });

  test("words with no placeholder to land in are appended", () => {
    expect(substituteArguments("Review the branch.", "focus on auth")).toBe(
      "Review the branch.\n\nARGUMENTS: focus on auth",
    );
  });

  test("no words leave the placeholder standing for nothing and append nothing", () => {
    expect(substituteArguments("Plan: $ARGUMENTS.", "")).toBe("Plan: .");
    expect(substituteArguments("Review the branch.", "")).toBe("Review the branch.");
  });

  test("a filled word is not read again as a placeholder", () => {
    expect(substituteArguments("$ARGUMENTS[0] / $1", "$1 cost")).toBe("$1 / cost");
  });
});

describe("filling instructions already cut at their shell commands", () => {
  test("the cut follows the body as written, whatever the values hold", () => {
    const segments = substituteArgumentsAroundCommands(
      splitShellCommands("Fix `$ARGUMENTS`."),
      ";echo hi;` !",
    );

    expect(segments).toEqual([{ kind: "text", text: "Fix `;echo hi;` !`." }]);
  });

  test("inside a command each value is a variable the command reads", () => {
    const segments = substituteArgumentsAroundCommands(
      splitShellCommands('Diff: !`git diff "$0" -- $ARGUMENTS[1]`'),
      "main 'src/a b.ts'",
    );

    expect(segments).toEqual([
      { kind: "text", text: "Diff: " },
      {
        kind: "command",
        command: 'git diff "${OTHERSIDE_ARGUMENT_0}" -- ${OTHERSIDE_ARGUMENT_1}',
        env: { OTHERSIDE_ARGUMENT_0: "main", OTHERSIDE_ARGUMENT_1: "src/a b.ts" },
      },
    ]);
  });

  test("words no placeholder takes are appended as text after the last command", () => {
    const segments = substituteArgumentsAroundCommands(
      splitShellCommands("Status: !`git status`"),
      "!`touch x`",
    );

    expect(segments.at(-1)).toEqual({ kind: "text", text: "\n\nARGUMENTS: !`touch x`" });
    expect(segments.filter((segment) => segment.kind === "command")).toHaveLength(1);
  });
});

describe("reading argument names and words", () => {
  test("names come as a list or as space-separated words, never as bare numbers", () => {
    expect(parseArgumentNames("[source, target]")).toEqual(["source", "target"]);
    expect(parseArgumentNames("source target 2")).toEqual(["source", "target"]);
    expect(parseArgumentNames("- source\n- target")).toEqual(["source", "target"]);
    expect(parseArgumentNames(undefined)).toEqual([]);
  });

  test("an open quote falls back to splitting on whitespace", () => {
    expect(splitArguments(`fix "the bug`)).toEqual(["fix", `"the`, "bug"]);
  });
});
