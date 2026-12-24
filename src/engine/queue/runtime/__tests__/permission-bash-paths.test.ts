import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReadOnlyBashCommand } from "@/engine/tools/_infra/command-analysis/read-only.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  bashBlockedReadPaths,
  bashPathOperands,
  writesGitOwnFiles,
} from "../permission-bash-paths.ts";

let base: string;
let workspace: string;
let outside: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "bash-read-paths-")));
  workspace = join(base, "project");
  outside = join(base, "elsewhere");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(workspace, "src", "app.ts"), "export {}");
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(outside, join(workspace, "src", "escape"));
  mkdirSync(join(workspace, "lib", "parts"), { recursive: true });
  writeFileSync(join(workspace, "lib", "parts", "util.ts"), "export {}");
  symlinkSync(join(workspace, "lib", "parts"), join(workspace, "lib", "alias"));
  mkdirSync(join(workspace, "chain"));
  symlinkSync(join(workspace, "src"), join(workspace, "chain", "to-src"));
  mkdirSync(join(workspace, "lib-copy", "parts"), { recursive: true });
  writeFileSync(join(workspace, "lib-copy", "parts", "util.ts"), "export {}");
});

afterAll(() => {
  removeScratch(base);
});

/** Whether a command runs with no prompt: proven read-only, and reading nothing outside. */
function runsUnasked(command: string): boolean {
  return (
    isReadOnlyBashCommand(command) &&
    bashBlockedReadPaths(command, workspace, [], () => false).length === 0
  );
}

describe("walks that follow links", () => {
  const walks = [
    "grep -R export",
    "grep -Rn export",
    "rg -L export",
    "find -L",
    "ls -LR",
    "du -L",
    "tree -l",
  ];

  it("run unasked when a link under them leads out: the operand itself is what is checked", () => {
    for (const walk of walks) {
      expect(runsUnasked(`${walk} lib`)).toBe(true);
      expect(runsUnasked(`${walk} src`)).toBe(true);
      expect(runsUnasked(`${walk} chain`)).toBe(true);
    }
    expect(runsUnasked("diff -r src lib")).toBe(true);
    expect(runsUnasked("ls -TLR src")).toBe(true);
  });

  it("ask when the operand they start from is a link that leads out", () => {
    for (const walk of ["grep -R export", "rg -L export", "find -L", "ls -LR"]) {
      expect(runsUnasked(`${walk} src/escape`)).toBe(false);
    }
  });

  it("are covered by a Read rule for where the operand leads", () => {
    const readAllowed = (path: string) => path.replaceAll("\\", "/").endsWith("src/escape");
    expect(bashBlockedReadPaths("grep -R secret src/escape", workspace, [], readAllowed)).toEqual(
      [],
    );
    expect(
      bashBlockedReadPaths("grep -R secret src/escape", workspace, [], () => false).length,
    ).toBeGreaterThan(0);
  });
});

describe("globs", () => {
  it("run unasked when the directory before the glob is inside, wherever the links it matches lead", () => {
    expect(runsUnasked("cat lib/*/util.ts")).toBe(true);
    expect(runsUnasked("ls src/*.ts")).toBe(true);
    expect(runsUnasked("cat src/*/secret.txt")).toBe(true);
    expect(runsUnasked("ls src/*")).toBe(true);
    expect(runsUnasked("cat chain/*/escape/secret.txt")).toBe(true);
  });

  it("ask when the directory before the glob leads out", () => {
    expect(runsUnasked("cat src/escape/*.txt")).toBe(false);
    expect(runsUnasked(`ls ${outside}/*`)).toBe(false);
  });
});

describe("read-only commands and paths given in an option", () => {
  it("ask before a search reads its patterns or ignore rules from outside", () => {
    const secret = join(outside, "secret.txt");
    for (const command of [
      `grep -f ${secret} src/app.ts`,
      `grep --file=${secret} src/app.ts`,
      `grep -r --exclude-from=${secret} export src`,
      `rg -f ${secret} src`,
    ]) {
      expect(runsUnasked(command)).toBe(false);
    }
  });

  it("run unasked when another reader takes a file from an option, outside or not", () => {
    const secret = join(outside, "secret.txt");
    for (const command of [
      `hexdump -f${secret} src/app.ts`,
      `diff --from-file=${secret} src/app.ts`,
      `du --exclude-from=${secret} src`,
      `tree --gitfile=${secret} src`,
      `date -r ${secret}`,
    ]) {
      expect(runsUnasked(command)).toBe(true);
    }
  });

  it("ask when such a file is the next word, read as the first operand", () => {
    const secret = join(outside, "secret.txt");
    for (const command of [`hexdump -f ${secret} src/app.ts`, `diff -X ${secret} src lib`]) {
      expect(runsUnasked(command)).toBe(false);
    }
  });
});

describe("readers whose paths are not checked", () => {
  it("run unasked on a path outside", () => {
    for (const command of [`du -sh ${outside}`, `tree ${outside}`, `df ${outside}`]) {
      expect(runsUnasked(command)).toBe(true);
    }
  });
});

describe("git and the files it reads", () => {
  it("ask before git diff compares a file outside, whether or not --no-index is given", () => {
    const secret = join(outside, "secret.txt");
    for (const command of [
      "git diff",
      "git diff HEAD~1 -- src/app.ts",
      "git diff main...HEAD --stat",
      "git diff --no-index src/app.ts lib/parts/util.ts",
    ]) {
      expect(runsUnasked(command)).toBe(true);
    }
    for (const command of [
      `git diff ${secret} src/app.ts`,
      `git diff --no-index ${secret} src/app.ts`,
      `git diff --stat -- ${secret}`,
      `git diff -U3 --no-index src/app.ts ${secret}`,
    ]) {
      expect(runsUnasked(command)).toBe(false);
    }
  });

  it("read the files git diff compares after a -<n> option", () => {
    expect(runsUnasked("git diff -2 src/app.ts")).toBe(true);
    expect(runsUnasked(`git diff -2 ${join(outside, "secret.txt")}`)).toBe(false);
  });

  it("run unasked when git takes ignore rules or revisions to skip from a file outside", () => {
    const secret = join(outside, "secret.txt");
    for (const command of [
      `git blame --ignore-revs-file ${secret} src/app.ts`,
      `git blame --ignore-revs-file=${secret} src/app.ts`,
      `git ls-files --exclude-from=${secret}`,
      `git ls-files -o -X ${secret}`,
      `git ls-files -X ${secret}`,
    ]) {
      expect(runsUnasked(command)).toBe(true);
    }
  });

  it("ask before git grep searches outside, and before a git diff option value names a file outside", () => {
    const secret = join(outside, "secret.txt");
    expect(runsUnasked("git grep export")).toBe(true);
    expect(runsUnasked("git grep -n export -- src")).toBe(true);
    expect(runsUnasked(`git grep secret ${outside}`)).toBe(false);
    expect(runsUnasked(`git grep -e secret -- ${secret}`)).toBe(false);
    expect(runsUnasked(`git diff -S ${secret}`)).toBe(false);
  });
});

describe("read-only commands that name a file outside the workspace", () => {
  it("read the word after jq --tab or -e as its value, not as a file", () => {
    const secret = join(outside, "secret.txt");
    expect(runsUnasked(`jq . ${secret}`)).toBe(false);
    for (const command of [`jq --tab . ${secret}`, `jq . -e ${secret}`]) {
      expect(runsUnasked(command)).toBe(true);
    }
  });

  it("ask when a search pattern is glued to -e", () => {
    const secret = join(outside, "secret.txt");
    expect(runsUnasked("grep -e export src/app.ts")).toBe(true);
    expect(runsUnasked("grep -eexport src/app.ts")).toBe(false);
    for (const command of [
      `grep -esecret ${secret}`,
      `grep -nesecret ${secret}`,
      `rg -esecret ${secret}`,
    ]) {
      expect(runsUnasked(command)).toBe(false);
    }
  });

  it("read find's starting points only before an option other than -H, -L and -P", () => {
    expect(runsUnasked(`find -L ${outside} -name secret.txt`)).toBe(false);
    for (const options of ["-s", "-x", "-E", "-O3", "-D stat"]) {
      expect(runsUnasked(`find ${options} ${outside} -name secret.txt`)).toBe(true);
    }
  });

  it("ask before any reader of its operands reads one outside", () => {
    const secret = join(outside, "secret.txt");
    for (const reader of ["fmt", "expand", "tsort"]) {
      expect(runsUnasked(`${reader} src/app.ts`)).toBe(true);
      expect(runsUnasked(`${reader} ${secret}`)).toBe(false);
    }
  });
});

describe("commands proven by their option table", () => {
  it("check base64's operands, and no path of fd, lsof or pgrep", () => {
    const secret = join(outside, "secret.txt");
    for (const reader of ["base64", "base64 -i", "base64 --input"]) {
      expect(runsUnasked(`${reader} src/app.ts`)).toBe(true);
      expect(runsUnasked(`${reader} ${secret}`)).toBe(false);
    }
    for (const command of [
      `base64 --input=${secret}`,
      `fd secret ${outside}`,
      `fd -L secret src`,
      `lsof ${secret}`,
      `pgrep -F ${secret} x`,
    ]) {
      expect(runsUnasked(command)).toBe(true);
    }
  });
});

describe("short option groups", () => {
  it("ask when a value is glued to its letter, and run unasked when it is the next word", () => {
    expect(runsUnasked("rg -t fish export src")).toBe(true);
    expect(runsUnasked("rg -tfish export src")).toBe(false);
    expect(runsUnasked("grep -e Root src/app.ts")).toBe(true);
    expect(runsUnasked("grep -eRoot src/app.ts")).toBe(false);
  });
});

describe("find -H", () => {
  it("runs unasked, and asks when a starting point it is given leads out", () => {
    expect(runsUnasked("find -H src -name app.ts")).toBe(true);
    expect(runsUnasked("find -H src/escape -name secret.txt")).toBe(false);
  });
});

describe("date", () => {
  it("runs unasked on seconds and a file inside", () => {
    for (const command of ["date -r 1700000000", "date -r src/app.ts"]) {
      expect(runsUnasked(command)).toBe(true);
    }
  });

  it("runs unasked on a reference file outside, and asks before it reads a file of dates", () => {
    const secret = join(outside, "secret.txt");
    expect(runsUnasked(`date -r ${secret}`)).toBe(true);
    expect(runsUnasked(`date --reference=${secret}`)).toBe(true);
    expect(runsUnasked(`date -f ${secret}`)).toBe(false);
    expect(runsUnasked(`date -uf ${secret}`)).toBe(false);
  });
});

describe("files named in options", () => {
  const inside = "src/app.ts";
  const forms = [
    (file: string) => `grep -f ${file} src`,
    (file: string) => `grep --file=${file} src`,
    (file: string) => `grep -r --exclude-from=${file} export src`,
    (file: string) => `rg -f ${file} src`,
    (file: string) => `diff -X ${file} src lib`,
    (file: string) => `hexdump -f ${file} src/app.ts`,
  ];
  const unchecked = [
    (file: string) => `diff --from-file=${file} src/app.ts`,
    (file: string) => `diff --to=${file} src/app.ts`,
    (file: string) => `du -X ${file} src/app.ts`,
    (file: string) => `tree --gitfile=${file} lib`,
    (file: string) => `find -f ${file} -name app.ts`,
  ];

  it("run unasked when the file is inside", () => {
    for (const form of [...forms, ...unchecked]) expect(runsUnasked(form(inside))).toBe(true);
  });

  it("ask when the file is outside and the search or the first operand names it", () => {
    const secret = join(outside, "secret.txt");
    for (const form of forms) expect(runsUnasked(form(secret))).toBe(false);
  });

  it("run unasked when the file is outside and only an option names it", () => {
    const secret = join(outside, "secret.txt");
    for (const form of unchecked) expect(runsUnasked(form(secret))).toBe(true);
  });

  it("ask when an optional number is followed by the pattern and a file outside", () => {
    const secret = join(outside, "secret.txt");
    expect(runsUnasked(`grep --context secret ${secret}`)).toBe(false);
    expect(runsUnasked(`grep -C secret ${secret}`)).toBe(false);
  });
});

describe("commands that write Git's own files", () => {
  it("names HEAD, objects, refs or hooks created where the command runs", () => {
    for (const command of [
      "mkdir -p objects refs hooks && touch HEAD && git status",
      "touch ./HEAD",
      "mkdir Objects",
      "mkdir -p refs/heads",
      "echo x > hooks/post-index-change",
      "printf x >> 'HEAD'",
      "cp /elsewhere/HEAD .",
      "mv stash/refs ..",
      "cp -t objects pack.idx",
    ]) {
      expect(writesGitOwnFiles(command)).toBe(true);
    }
  });

  it("leaves other writes and reads alone", () => {
    for (const command of [
      "mkdir -p build && git status",
      "touch head.txt",
      "cat HEAD",
      "rm -rf objects",
      "git log > out.txt",
      "cp HEAD backup/",
    ]) {
      expect(writesGitOwnFiles(command)).toBe(false);
    }
  });
});

describe("a path is checked as the shell opens it", () => {
  const SHELL =
    process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/bash";
  const SPELLINGS = [
    "../elsewhere/secret.txt",
    '"../elsewhere/secret.txt"',
    "..\\/elsewhere\\/secret.txt",
    "$'../elsewhere/secret.txt'",
    "$'\\x2e\\x2e/elsewhere/secret.txt'",
    "..$'/elsewhere/secret.txt'",
    '$"../elsewhere/secret.txt"',
    "../else\\\nwhere/secret.txt",
    '"..\\elsewhere\\secret.txt"',
    "'..\\elsewhere\\secret.txt'",
  ];

  it("asks whenever the command would really read a file outside", () => {
    const absolute = join(outside, "secret.txt");
    const slashed = absolute.replaceAll("\\", "/");
    const drive = slashed.replace(
      /^([A-Za-z]):/,
      (_, letter: string) => `/${letter.toLowerCase()}`,
    );
    const spellings = [
      ...SPELLINGS,
      `"${absolute}"`,
      `'${absolute}'`,
      `"${slashed}"`,
      `"${drive}"`,
      `"${slashed.replace(/^([A-Za-z]:)\//, "$1")}"`,
    ];
    let reached = 0;
    for (const spelling of spellings) {
      for (const command of [`cat ${spelling}`, `grep secret ${spelling}`, `cat -- ${spelling}`]) {
        const run = Bun.spawnSync([SHELL, "-c", command], {
          cwd: workspace,
          stdout: "pipe",
          stderr: "ignore",
        });
        if (!run.stdout.toString().includes("secret")) continue;
        reached += 1;
        expect({ command, unasked: runsUnasked(command) }).toEqual({ command, unasked: false });
      }
    }
    expect(reached).toBeGreaterThan(20);
  });

  it("keeps a backslash the shell keeps, and an ordinary quoted pattern unasked", () => {
    expect(bashPathOperands('cat "a\\b.txt"', workspace).reads[0]).toBe("a\\b.txt");
    expect(bashPathOperands('cat "a\\"b.txt"', workspace).reads[0]).toBe('a"b.txt');
    expect(runsUnasked('grep "export\\b" src/app.ts')).toBe(true);
    expect(runsUnasked('grep "export$" src/app.ts')).toBe(true);
    expect(runsUnasked("grep 'export$' src/app.ts")).toBe(true);
  });
});
