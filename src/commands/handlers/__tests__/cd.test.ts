import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, normalize, resolve } from "node:path";
import type { SlashCommand } from "@/commands/catalog.ts";
import { handleCd, validateCdTarget } from "@/commands/handlers/cd.ts";
import { isImmediateSlash } from "@/commands/immediate.ts";
import type { SlashContext } from "@/commands/types.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { isPathTrusted, setPathTrusted } from "@/kernel/config/project-trust.ts";
import { evaluateCdPermission } from "@/kernel/permissions/cd.ts";
import type { PermissionRule } from "@/kernel/permissions/types.ts";
import { expandPath } from "@/kernel/std/fs/expand-path.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { FolderTrustPanelProps } from "@/ui/panels/folder-trust/string-view.ts";

const CMD: SlashCommand = {
  name: "cd",
  kind: "instant",
  description: "Move this session to a new working directory",
  argumentHint: "<path>",
};

function openTrustQuestion(): FolderTrustPanelProps | null {
  const top = overlayStore.getState().openStack.at(-1);
  return top?.name === "folderTrust" ? (top.props as FolderTrustPanelProps) : null;
}

/** Answers the open trust question the way its panel would, closing it. */
function answerTrustQuestion(
  question: FolderTrustPanelProps,
  answer: Parameters<FolderTrustPanelProps["onDone"]>[0],
): void {
  overlayStack.closeTop();
  question.onDone(answer);
}

async function waitForQuestion(): Promise<FolderTrustPanelProps> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const question = openTrustQuestion();
    if (question) return question;
    await Bun.sleep(1);
  }
  throw new Error("expected a directory trust question");
}

async function finishMove(move: Promise<unknown>): Promise<void> {
  const question = openTrustQuestion();
  if (question) answerTrustQuestion(question, "cancel");
  await move;
}

async function withoutTrustQuestion<T>(operation: () => Promise<T>): Promise<T> {
  const unexpected: string[] = [];
  const unsubscribe = overlayStore.subscribe(() => {
    const question = openTrustQuestion();
    if (!question) return;
    unexpected.push(question.folder);
    answerTrustQuestion(question, "cancel");
  });
  const result = operation();
  try {
    const value = await result;
    expect(unexpected).toEqual([]);
    return value;
  } finally {
    unsubscribe();
    await result;
  }
}

function makeCtx(session: Session): SlashContext {
  const injections: string[] = [];
  const configs: UserConfig[] = [];
  return {
    broker: {
      read: () => ({
        provider: "anthropic",
        model: "x",
        effort: null,
        fastMode: false,
        permissionMode: "default",
        ultracode: false,
      }),
    } as never,
    session,
    agent: {
      pushInjection: (text: string) => {
        injections.push(text);
      },
      updateConfig: (config: UserConfig) => {
        configs.push(config);
      },
    } as never,
    exit: () => {},
    clearTranscript: () => {},
    openOverlay: () => {},
    _injections: injections,
    _configs: configs,
  } as SlashContext & { _injections: string[]; _configs: UserConfig[] };
}

describe("expandPath", () => {
  it("expands ~ and ~/", () => {
    expect(expandPath("~")).toBe(homedir());
    expect(expandPath("~/Documents")).toBe(join(homedir(), "Documents"));
  });

  it("resolves relative paths against baseDir", () => {
    expect(expandPath("sub", "/tmp/base")).toBe(resolve("/tmp/base", "sub"));
  });

  it("keeps absolute paths", () => {
    expect(expandPath("/usr/bin")).toBe(normalize("/usr/bin"));
  });
});

describe("busy-turn handling", () => {
  it("queues /cd instead of mutating cwd during a turn", () => {
    expect(isImmediateSlash("/cd subdir")).toBe(false);
  });
});

describe("validateCdTarget + handleCd", () => {
  let root: string;
  let priorTracked: string;
  let priorProcessCwd: string;
  let priorConfigDir: string | undefined;

  beforeEach(async () => {
    root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-cd-")));
    priorTracked = getTrackedCwd();
    priorProcessCwd = process.cwd();
    priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    setTrackedCwd(root);
    await setPathTrusted(root);
  });

  afterEach(() => {
    while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
    setTrackedCwd(priorTracked);
    process.chdir(priorProcessCwd);
    if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
    removeScratch(root);
  });

  it("requires an argument", async () => {
    const session = new Session("s1", canonicalizeCwd(root));
    const result = await handleCd(CMD, "", makeCtx(session));
    expect(result.feedback).toBe("Usage: /cd <path>");
    expect(session.cwd).toBe(root);
  });

  it("defaults an untrusted directory prompt to staying put", async () => {
    const destination = mkdtempSync(join(tmpdir(), "otherside-cd-target-"));
    const session = new Session("s-trust-no", root);
    const move = handleCd(CMD, destination, makeCtx(session));
    try {
      const question = await waitForQuestion();
      expect(question.situation).toBe("move");
      expect(question.folder).toBe(canonicalizeCwd(destination));
      answerTrustQuestion(question, "refuse");
      const result = await move;
      expect(result.feedback).toBe(`Staying in ${root}`);
      expect(session.cwd).toBe(root);
      expect(isPathTrusted(destination)).toBe(false);
    } finally {
      try {
        await finishMove(move);
      } finally {
        // Windows cannot remove the process's current working directory.
        process.chdir(root);
        setTrackedCwd(root);
        removeScratch(destination);
      }
    }
  });

  it("persists accepted trust and moves the session", async () => {
    const destination = mkdtempSync(join(tmpdir(), "otherside-cd-target-"));
    const expected = await realpath(destination);
    mkdirSync(join(destination, ".otherside"), { recursive: true });
    writeFileSync(
      join(destination, ".otherside", "settings.json"),
      JSON.stringify({ outputStyle: "Explanatory" }),
    );
    const session = new Session("s-trust-yes", root);
    const ctx = makeCtx(session) as SlashContext & {
      _injections: string[];
      _configs: UserConfig[];
    };
    const move = handleCd(CMD, destination, ctx);
    try {
      answerTrustQuestion(await waitForQuestion(), "trust");
      const result = await move;
      expect(result.feedback).toBe(`Moved to ${expected}`);
      expect(session.cwd).toBe(expected);
      expect(session.storageCwd).toBe(expected);
      expect(getTrackedCwd()).toBe(expected);
      // Everything that resolves from the process directory follows the move.
      expect(await realpath(process.cwd())).toBe(expected);
      // The destination's own settings are the config now in force.
      expect(ctx._configs.at(-1)?.outputStyle).toBe("Explanatory");
      expect(ctx._injections[0]).toContain(`project skills now come from ${expected}`);
      expect(isPathTrusted(destination)).toBe(true);
      expect(isPathTrusted(expected)).toBe(true);
      expect(ctx._injections[0]).toContain("working directory has changed");
      expect(ctx._injections[0]).toContain("via /cd");
    } finally {
      try {
        await finishMove(move);
      } finally {
        // Windows cannot remove the process's current working directory.
        process.chdir(root);
        setTrackedCwd(root);
        removeScratch(destination);
      }
    }
  });

  it("names what the destination carries and applies it only after the move is trusted", async () => {
    const destination = mkdtempSync(join(tmpdir(), "otherside-cd-target-"));
    mkdirSync(join(destination, ".otherside"), { recursive: true });
    writeFileSync(
      join(destination, ".otherside", "settings.json"),
      JSON.stringify({
        hooks: { cwdChanged: [{ matcher: "", command: "echo placeholder" }] },
        permissions: { allow: ["Bash(make:*)", "Bash(make test:*)"] },
      }),
    );
    const session = new Session("s-trust-carried", root);
    const ctx = makeCtx(session) as SlashContext & { _configs: UserConfig[] };
    setRuntimeKind("interactive");
    const move = handleCd(CMD, destination, ctx);
    try {
      const question = await waitForQuestion();
      expect(question.items.map((item) => item.kind)).toEqual(["hook", "allow_rule", "allow_rule"]);
      expect(ctx._configs).toEqual([]);
      answerTrustQuestion(question, "trust");
      await move;
      expect(ctx._configs.at(-1)?.hooks?.cwdChanged?.length).toBe(1);
    } finally {
      setRuntimeKind(null);
      try {
        await finishMove(move);
      } finally {
        process.chdir(root);
        setTrackedCwd(root);
        removeScratch(destination);
      }
    }
  });

  it("trusts a repository folder at the repository's root, so moving to the root asks nothing", async () => {
    const repo = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-cd-repo-")));
    const inner = join(repo, "src");
    mkdirSync(inner);
    expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
    const session = new Session("s-trust-repo", root);
    const ctx = makeCtx(session);
    const move = handleCd(CMD, inner, ctx);
    try {
      answerTrustQuestion(await waitForQuestion(), "trust");
      await move;
      expect(isPathTrusted(repo)).toBe(true);
      const result = await withoutTrustQuestion(() => handleCd(CMD, repo, ctx));
      expect(result.feedback).toBe(`Moved to ${repo}`);
    } finally {
      try {
        await finishMove(move);
      } finally {
        process.chdir(root);
        setTrackedCwd(root);
        removeScratch(repo);
      }
    }
  });

  it("moves to relative directories with spaces", async () => {
    const destination = join(root, "space dir");
    mkdirSync(destination);
    const expected = await realpath(destination);
    const session = new Session("s-relative", root);
    const result = await withoutTrustQuestion(() => handleCd(CMD, "space dir", makeCtx(session)));
    expect(result.feedback).toBe(`Moved to ${expected}`);
    expect(session.cwd).toBe(expected);
  });

  it("rejects an unexpected trust question without approving it or leaving a pending move", async () => {
    const destination = mkdtempSync(join(tmpdir(), "otherside-cd-target-"));
    const session = new Session("s-unexpected-trust", root);
    try {
      await expect(
        withoutTrustQuestion(() => handleCd(CMD, destination, makeCtx(session))),
      ).rejects.toThrow();
      expect(openTrustQuestion()).toBeNull();
      expect(session.cwd).toBe(root);
      expect(isPathTrusted(destination)).toBe(false);
    } finally {
      removeScratch(destination);
    }
  });

  it("reports a canonical same-directory no-op", async () => {
    const expected = await realpath(root);
    const session = new Session("s-same", root);
    const result = await withoutTrustQuestion(() => handleCd(CMD, ".", makeCtx(session)));
    expect(result.feedback).toBe(`Already in ${expected}.`);
    expect(session.cwd).toBe(root);
  });

  it("errors for missing and non-directory paths", async () => {
    const session = new Session("s4", canonicalizeCwd(root));
    const missing = await handleCd(CMD, join(root, "nope"), makeCtx(session));
    expect(missing.feedback).toContain("Couldn't find a directory");

    const file = join(root, "file.txt");
    writeFileSync(file, "x");
    const notDir = await handleCd(CMD, file, makeCtx(session));
    expect(notDir.feedback).toContain("is not a directory");
    expect(notDir.feedback).toContain(root);
  });

  it("blocks Cd deny rules", async () => {
    const dest = join(root, "blocked");
    mkdirSync(dest);
    const rules: PermissionRule[] = [
      {
        source: "userSettings",
        ruleBehavior: "deny",
        ruleValue: { toolName: "Cd" },
      },
    ];
    const check = evaluateCdPermission(
      { requestedPath: dest, canonicalPath: dest },
      { rules, baseCwd: root },
    );
    expect(check.result).toBe("blockedByRule");

    const v = await validateCdTarget(dest, root);
    // validate uses live rules from config; still returns ok without a deny in settings.
    // Unit-check the permission helper above is the authoritative deny path.
    expect(v.result === "ok" || v.result === "blocked_by_rule").toBe(true);
  });
});
