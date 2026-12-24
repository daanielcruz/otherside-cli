import { describe, expect, test } from "bun:test";
import { gitBashScriptArgument, shellCommand } from "@/kernel/std/proc/shell.ts";

describe("a script handed to Git Bash", () => {
  test("doubles the backslashes Git Bash would pair up, but not those the quoting doubles", () => {
    expect(gitBashScriptArgument("a\\\\b")).toBe(" a\\\\\\\\b");
    expect(gitBashScriptArgument('say \\"hi\\"')).toBe(' say \\"hi\\"');
    expect(gitBashScriptArgument("ends\\")).toBe(" ends\\");
  });

  test.skipIf(process.platform !== "win32")("arrives as it was written", () => {
    const texts = [
      "\\",
      "\\\\",
      "\\\\\\",
      "\\\\\\\\",
      '"',
      '\\"',
      '\\\\"',
      "$HOME",
      "%PATH%",
      "*.x",
    ];
    for (const text of texts.flatMap((part) => [
      part,
      `a${part}b`,
      `a ${part} b`,
      `${part}${part}`,
    ])) {
      const run = Bun.spawnSync(shellCommand(`cat <<'END'\n${text}\nEND`));
      expect(run.stdout.toString()).toBe(`${text}\n`);
    }
    const noBlank = Bun.spawnSync(shellCommand("echo${IFS}a\\\\b"));
    expect(noBlank.stdout.toString()).toBe("a\\b\n");
  });
});
