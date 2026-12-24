import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configPath,
  loadConfigSync,
  projectConfigKey,
  type UserConfig,
} from "@/kernel/config/config.ts";
import { clearPathTrusted, isPathTrusted } from "@/kernel/config/project-trust.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { StringViewDispatch } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { UNSAVED_TRUST_NOTICE } from "@/ui/app/folder-trust-prompt.ts";
import type {
  FolderTrustAnswer,
  FolderTrustPanelProps,
} from "@/ui/panels/folder-trust/string-view.ts";
import { askStartupQuestions, type StartupOutcome } from "../startup-questions.ts";

const FOLDER_HOOK = "echo folder-start";

let root: string;
let folder: string;
let priorConfigDir: string | undefined;
let applied: UserConfig[];

const agent = { updateConfig: (config: UserConfig) => void applied.push(config) };

function openQuestion(): FolderTrustPanelProps {
  const top = overlayStore.getState().openStack.at(-1);
  if (top?.name !== "folderTrust") throw new Error("the folder trust question is not open");
  return top.props as FolderTrustPanelProps;
}

/** The launch's questions in an untrusted folder, with the theme chosen and a provider signed in. */
function askAtStart(
  viewClosed: Promise<void> = new Promise<void>(() => {}),
): Promise<StartupOutcome> {
  return askStartupQuestions(
    {
      agent,
      turnDispatch: {} as StringViewDispatch,
      cfg: { theme: "dark" },
      cwd: folder,
      provider: "deepseek",
      startsSignedOut: false,
      providerNamedAtLaunch: false,
      asksFolderTrust: true,
    },
    viewClosed,
  );
}

async function answerStart(answer: FolderTrustAnswer): Promise<StartupOutcome> {
  const outcome = askAtStart();
  await Bun.sleep(0);
  openQuestion().onDone(answer);
  return await outcome;
}

beforeEach(() => {
  root = canonicalizeCwd(mkdtempSync(join(tmpdir(), "otherside-start-trust-")));
  folder = join(root, "folder");
  mkdirSync(join(folder, ".otherside"), { recursive: true });
  writeFileSync(
    join(folder, ".otherside", "settings.json"),
    JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: "", hooks: [{ type: "command", command: FOLDER_HOOK }] }],
      },
      permissions: { allow: ["Bash(npm test:*)"] },
    }),
  );
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  mkdirSync(join(root, "config"), { recursive: true });
  setRuntimeKind("interactive");
  applied = [];
});

afterEach(async () => {
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
  setRuntimeKind(null);
  // A yes kept for the session lives as long as the process, so it is withdrawn here.
  await clearPathTrusted(folder);
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  removeScratch(root);
});

describe("the start question", () => {
  it("opens with what the folder's own files would apply", async () => {
    void askAtStart();
    await Bun.sleep(0);

    const question = openQuestion();
    expect(question.situation).toBe("start");
    expect(question.items.map((item) => item.kind)).toEqual(["hook", "allow_rule"]);
  });

  it("leaves with status 0 on Esc, and 1 on No, on the exit key twice, or when the view closes", async () => {
    expect(await answerStart("cancel")).toEqual({ started: false, exitStatus: 0 });
    expect(await answerStart("refuse")).toEqual({ started: false, exitStatus: 1 });
    expect(await answerStart("quit")).toEqual({ started: false, exitStatus: 1 });
    expect(await askAtStart(Promise.resolve())).toEqual({ started: false, exitStatus: 1 });
    expect(isPathTrusted(folder)).toBe(false);
    expect(applied).toEqual([]);
    expect(existsSync(configPath())).toBe(false);
  });

  it("saves a yes and puts the folder's hooks in force at once", async () => {
    const outcome = await answerStart("trust");

    expect(outcome.started).toBe(true);
    if (!outcome.started || outcome.folderLoaded === null) return;
    const config = await outcome.folderLoaded;
    expect(outcome.notices).toEqual([]);
    expect(loadConfigSync().projects?.[projectConfigKey(folder)]).toEqual({ trustAccepted: true });
    const hooks = (config.hooks?.sessionStart ?? []).map((entry) =>
      "command" in entry ? entry.command : "",
    );
    expect(hooks).toContain(FOLDER_HOOK);
    expect(applied).toEqual([config]);
  });

  it("keeps a yes for the session and says so when the settings file cannot take it", async () => {
    writeFileSync(`${configPath()}.lock`, JSON.stringify({ owner: "another", pid: process.pid }));

    const outcome = await answerStart("trust");

    expect(outcome.started).toBe(true);
    if (!outcome.started || outcome.folderLoaded === null) return;
    const config = await outcome.folderLoaded;
    expect(outcome.notices).toEqual([UNSAVED_TRUST_NOTICE]);
    expect(isPathTrusted(folder)).toBe(true);
    expect(existsSync(configPath())).toBe(false);
  }, 15_000);
});
