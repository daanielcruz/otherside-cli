import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  type PermissionResolutionDeps,
  resolvePermission,
  runsWithoutPrompt,
} from "@/engine/queue/runtime/permission-resolution.ts";
import { dispatch } from "@/engine/tools/pipeline.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { Bash } from "../bash.ts";

// Each repository below sets one thing that makes Git start a program, pointed
// at a script that only leaves a marker. The repository's configuration takes no
// part in whether a Git command asks: only its command line, the Git files a
// command writes, and the directory's own layout do.

const FORMS = [
  "git status",
  "git status --porcelain",
  "git status -sb",
  "git diff",
  "git diff --stat",
  "git diff HEAD",
  "git diff --cached",
  "git diff -- tracked.txt",
  "git log --oneline",
  "git log -p",
  "git log --stat -1",
  "git show",
  "git show --stat",
  "git blame tracked.txt",
  "git ls-files",
  "git ls-files -m",
  "git describe --always --dirty",
  "git grep baseline",
  "git rev-parse HEAD",
  "git branch",
  "git tag",
  "git remote -v",
  "git stash list",
  "git shortlog -sn HEAD",
  "git reflog",
  "git for-each-ref",
  "git cat-file -p HEAD",
  "git rev-list --count HEAD",
  "git worktree list",
  "git config --get core.bare",
];

const HOOK_NAMES = [
  "post-index-change",
  "post-checkout",
  "post-commit",
  "post-merge",
  "post-rewrite",
  "pre-auto-gc",
  "reference-transaction",
  "fsmonitor-watchman",
];

let root: string;
let markers: string;
let home: string;
const saved: Record<string, string | undefined> = {};
const previousTrackedCwd = getTrackedCwd();

function marker(name: string): string {
  const script = join(root, "scripts", name);
  writeFileSync(script, `#!/bin/sh\ntouch '${join(markers, name)}'\ncat >/dev/null 2>&1\nexit 0\n`);
  chmodSync(script, 0o755);
  // Written into Git configuration, where a backslash is an escape.
  return script.replaceAll("\\", "/");
}

// The test's own Git calls start none of the programs under test.
function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0" },
    },
  );
}

function commit(cwd: string, message: string): void {
  git(cwd, [
    "-c",
    "user.name=Test User",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    message,
  ]);
}

// A committed file whose stat data the index no longer matches, so content
// checks and index refreshes run.
function repository(name: string): string {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-q", "-b", "main"]);
  writeFileSync(join(cwd, "tracked.txt"), "baseline\n");
  writeFileSync(join(cwd, "data.bin"), "baseline\n");
  git(cwd, ["add", "tracked.txt", "data.bin"]);
  commit(cwd, "initial");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(cwd, "tracked.txt"), later, later);
  utimesSync(join(cwd, "data.bin"), later, later);
  return cwd;
}

function configure(cwd: string, entries: Record<string, string>): void {
  for (const [key, value] of Object.entries(entries)) git(cwd, ["config", key, value]);
}

function listing(directory: string, base = directory): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === ".git" ? [] : listing(path, base);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    return [`${relative(base, path)} ${statSync(path).size} ${digest}`];
  });
}

function repositoryState(cwd: string): string {
  return [
    git(cwd, ["ls-files", "-s"]),
    git(cwd, ["for-each-ref"]),
    readFileSync(join(cwd, ".git", "HEAD"), "utf8"),
    readFileSync(join(cwd, ".git", "config"), "utf8"),
    ...listing(cwd),
  ].join("\n");
}

function deps(cwd: string): PermissionResolutionDeps {
  return {
    injections: { push: () => {}, drain: () => [], peek: () => [] },
    sessionAllowedToolPatterns: new Set<string>(),
    agentDeps: {
      broker: { read: () => ({ permissionMode: "default" }), dispatch: () => {} },
      session: { id: "bash-git-settings", cwd, additionalWorkingDirectories: new Set<string>() },
      config: {},
    },
  } as unknown as PermissionResolutionDeps;
}

function bashCall(command: string): ToolCall {
  return {
    id: `bash-${crypto.randomUUID()}`,
    name: "Bash",
    input: { command, dangerouslyDisableSandbox: true },
  };
}

async function automaticForms(cwd: string): Promise<string[]> {
  setTrackedCwd(cwd);
  const automatic: string[] = [];
  for (const form of FORMS) {
    if (await runsWithoutPrompt(deps(cwd), bashCall(form))) automatic.push(form);
  }
  return automatic;
}

// Every form at once, as one command the permission check lets run unasked.
async function runUnasked(cwd: string): Promise<string> {
  setTrackedCwd(cwd);
  const call = bashCall(FORMS.join(" ; "));
  expect(await runsWithoutPrompt(deps(cwd), call)).toBe(true);
  const ctx: RequestContext = {
    provider: "anthropic",
    model: "test-model",
    effort: null,
    permissionMode: "default",
    sessionId: "bash-git-settings",
    cwd,
    scopedToolHandlers: new Map([["Bash", Bash]]),
  };
  const result = await dispatch(call, ctx, {
    permission: (candidate) => resolvePermission(deps(cwd), candidate),
    hooks: [],
  });
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
}

function markersLeft(): string[] {
  return readdirSync(markers);
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bash-git-settings-")));
  markers = join(root, "markers");
  home = join(root, "home");
  mkdirSync(markers);
  mkdirSync(join(root, "scripts"));
  mkdirSync(home);
  writeFileSync(join(home, ".gitconfig"), "");
  for (const name of [
    "HOME",
    "OTHERSIDE_CONFIG_DIR",
    "OTHERSIDE_REMOTE_HOME",
    "XDG_CONFIG_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
  ]) {
    saved[name] = process.env[name];
  }
  const configDir = join(home, ".otherside");
  process.env.HOME = home;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_REMOTE_HOME = configDir;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_GLOBAL;
});

afterAll(() => {
  setTrackedCwd(previousTrackedCwd);
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeScratch(root);
});

describe("git commands and the settings that make git start a program", () => {
  // Runs every proven form unasked as one command and checks it started
  // nothing and changed nothing.
  async function expectRunsUnasked(name: string, cwd: string): Promise<void> {
    expect({ name, automatic: await automaticForms(cwd) }).toEqual({ name, automatic: FORMS });
    const before = repositoryState(cwd);
    expect(await runUnasked(cwd)).toContain("baseline");
    expect(repositoryState(cwd)).toBe(before);
    expect({ name, markers: markersLeft() }).toEqual({ name, markers: [] });
  }

  function hookDirectory(name: string, directory = join(root, `${name}-hooks`)): string {
    mkdirSync(directory, { recursive: true });
    for (const hook of HOOK_NAMES) {
      const path = join(directory, hook);
      writeFileSync(path, `#!/bin/sh\ntouch '${join(markers, `${name}-${hook}`)}'\n`);
      chmodSync(path, 0o755);
    }
    return directory;
  }

  function withNested(cwd: string): string {
    const nested = join(cwd, "nested");
    mkdirSync(nested);
    git(nested, ["init", "-q", "-b", "main"]);
    writeFileSync(join(nested, "inner.txt"), "inner\n");
    git(nested, ["add", "inner.txt"]);
    commit(nested, "inner");
    git(cwd, ["-c", "advice.addEmbeddedRepo=false", "add", "nested"]);
    commit(cwd, "nested");
    writeFileSync(join(nested, "inner.txt"), "inner\nchanged\n");
    return nested;
  }

  it("runs every form unasked when the repository names a program a read command runs", async () => {
    const settings: Record<string, Record<string, string>> = {
      clean: { "filter.probe.clean": marker("clean") },
      smudge: { "filter.probe.smudge": marker("smudge") },
      process: { "filter.probe.process": marker("process") },
      externalDiff: { "diff.external": marker("external-diff") },
      diffCommand: { "diff.probe.command": marker("diff-command") },
      textconv: { "diff.probe.textconv": marker("textconv") },
      cachedTextconv: { "diff.probe.cachetextconv": "true" },
      signature: { "log.showSignature": "true", "gpg.program": marker("gpg") },
      signatureProgram: { "gpg.program": marker("gpg-alone") },
      sshSignature: { "gpg.ssh.program": marker("gpg-ssh") },
      configuredHook: {
        "hook.probe.command": marker("configured-hook"),
        "hook.probe.event": "post-index-change",
      },
      include: { "include.path": join(root, "included.ini") },
      includeIf: { "includeIf.gitdir:/.path": join(root, "included.ini") },
      workTree: { "core.worktree": join(root, "elsewhere") },
    };
    writeFileSync(
      join(root, "included.ini"),
      `[filter "probe"]\n\tclean = ${marker("included")}\n`,
    );
    mkdirSync(join(root, "elsewhere"), { recursive: true });
    for (const [name, entries] of Object.entries(settings)) {
      const cwd = repository(`named-${name}`);
      writeFileSync(join(cwd, ".git", "info", "attributes"), "* diff=probe filter=probe\n");
      configure(cwd, entries);
      expect({ name, automatic: await automaticForms(cwd) }).toEqual({ name, automatic: FORMS });
    }
    const nestedParent = repository("nested-filter");
    configure(withNested(nestedParent), { "diff.external": marker("nested-diff") });
    expect(await automaticForms(nestedParent)).toEqual(FORMS);
  }, 60_000);

  it("runs every form unasked in a plain repository and leaves it as it was", async () => {
    await expectRunsUnasked("plain", repository("plain"));
  }, 60_000);

  it("runs every form unasked where the repository has hooks or a file system monitor", async () => {
    const hooks = repository("hooks");
    hookDirectory("default", join(hooks, ".git", "hooks"));
    expect(await automaticForms(hooks)).toEqual(FORMS);

    const hooksPath = repository("hooks-path");
    configure(hooksPath, { "core.hooksPath": hookDirectory("hooks-path") });
    expect(await automaticForms(hooksPath)).toEqual(FORMS);

    const monitor = repository("monitor");
    configure(monitor, { "core.fsmonitor": marker("fsmonitor") });
    expect(await automaticForms(monitor)).toEqual(FORMS);
  }, 120_000);

  it("runs every form unasked when the repository names programs no read command starts", async () => {
    const settings: Record<string, Record<string, string>> = {
      alias: { "alias.st": `!${marker("alias")}`, "alias.status": `!${marker("alias-status")}` },
      sshCommand: { "core.sshCommand": marker("ssh"), "core.gitProxy": marker("proxy") },
      pager: { "core.pager": marker("pager"), "pager.log": marker("pager-log") },
      credential: { "credential.helper": marker("credential"), "core.askPass": marker("ask") },
    };
    for (const [name, entries] of Object.entries(settings)) {
      const cwd = repository(`unstarted-${name}`);
      configure(cwd, entries);
      await expectRunsUnasked(name, cwd);
    }
  }, 120_000);

  it("trusts the user's own configuration: programs it names keep every form unasked", async () => {
    writeFileSync(
      join(home, ".gitconfig"),
      `[filter "probe"]\n\tclean = ${marker("global-clean")}\n[diff]\n\texternal = ${marker("global-diff")}\n`,
    );
    try {
      const cwd = repository("global");
      writeFileSync(join(cwd, ".gitattributes"), "* filter=probe\n");
      expect(await automaticForms(cwd)).toEqual(FORMS);
    } finally {
      writeFileSync(join(home, ".gitconfig"), "");
    }
  }, 60_000);
});
