import { describe, expect, it } from "bun:test";
import {
  expandShellPrefix,
  hasShellPrefix,
  runShellCommands,
  splitShellCommands,
} from "@/kernel/std/proc/shell-prefix.ts";

describe("hasShellPrefix", () => {
  it("finds inline and block commands, and nothing in plain text", () => {
    expect(hasShellPrefix("Branch: !`git branch`")).toBe(true);
    expect(hasShellPrefix("```!\ngit status\n```")).toBe(true);
    expect(hasShellPrefix("Say hi! Then `run tests`.")).toBe(false);
    expect(hasShellPrefix("Plain instructions.")).toBe(false);
  });
});

describe("expandShellPrefix", () => {
  it("inserts command output verbatim even when it contains $-substitution patterns", async () => {
    // `$&`/`$1`/`$$` in the output must NOT be reinterpreted as String.replace
    // replacement patterns (which would splice in the matched text).
    const out = await expandShellPrefix("pre !`printf '%s' '$& $1 $$'` post");
    expect(out).toBe("pre $& $1 $$ post");
  });
});

describe("splitShellCommands", () => {
  it("cuts a text at its commands in order, and a marker inside a block is the block's", () => {
    expect(splitShellCommands("a !`one` b\n```!\ntwo !`three`\n```\nc")).toEqual([
      { kind: "text", text: "a " },
      { kind: "command", command: "one" },
      { kind: "text", text: " b\n" },
      { kind: "command", command: "two !`three`" },
      { kind: "text", text: "\nc" },
    ]);
  });
});

describe("runShellCommands", () => {
  it("hands a command its variables and never reads the text around it for commands", async () => {
    const out = await runShellCommands([
      { kind: "text", text: "!`echo text` " },
      { kind: "command", command: `printf '%s' "$VALUE"`, env: { VALUE: "$(echo no) `echo no`" } },
    ]);
    expect(out).toBe("!`echo text` $(echo no) `echo no`");
  });
});
