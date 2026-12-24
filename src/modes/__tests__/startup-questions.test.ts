import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveStartupBroker } from "@/boot/startup-broker.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { projectSettingsPath } from "@/kernel/config/scope.ts";
import * as mcpModule from "@/kernel/mcp/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import { askStartupQuestions, type StartupOutcome } from "@/modes/interactive/startup-questions.ts";
import { getProcessBroker } from "@/store/app-store/broker.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { StringViewDispatch } from "@/ui/app/dispatch/string-view-dispatch.ts";
import * as folderTrustPromptModule from "@/ui/app/folder-trust-prompt.ts";
import type {
  McpApprovalChoice,
  McpApprovalPanelProps,
} from "@/ui/panels/mcp-approval/string-view.ts";

const CREDENTIAL_ENV = [
  "OTHERSIDE_DEEPSEEK_API_KEY",
  "DEEPSEEK_API_KEY",
  "OTHERSIDE_KIMI_API_KEY",
  "KIMI_API_KEY",
  "OTHERSIDE_MINIMAX_API_KEY",
  "MINIMAX_API_KEY",
  "OTHERSIDE_OPENAI_API_KEY",
  "OPENAI_API_KEY",
  "OTHERSIDE_OPENAI_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "OTHERSIDE_ANTHROPIC_API_KEY",
  "ANTHROPIC_API_KEY",
] as const;

const turnDispatch = {
  broker: { dispatch: () => {}, read: () => ({}) },
  config: {},
  onConfigChange: () => {},
} as unknown as StringViewDispatch;
const agent = { updateConfig: () => {} };
const savedEnv = new Map<string, string | undefined>();
let workspace = "";
/** What was put in front of the person, in order, each answered as soon as it appeared. */
let asked: { name: string; initialProvider?: unknown }[] = [];
let stopAnswering: () => void = () => {};
/** How the server question is answered when it appears; null closes it unanswered. */
let answerServers: (servers: readonly string[]) => McpApprovalChoice | null = (servers) => ({
  approved: [...servers],
  rejected: [],
  approveFuture: false,
});

function emptyOverlays(): void {
  overlayStore.setState(() => ({ openStack: [], pendingChain: [], slices: {} }));
}

/** Notes every panel the moment it opens, then closes it the way a choice would. */
function answerPanelsAsTheyOpen(): () => void {
  let seen = 0;
  return overlayStore.subscribe(() => {
    const state = overlayStore.getState();
    const top = state.openStack.at(-1);
    if (state.openStack.length <= seen || top === undefined) {
      seen = state.openStack.length;
      return;
    }
    seen = state.openStack.length;
    const provider = (top.props as { initialProvider?: unknown } | undefined)?.initialProvider;
    asked.push(
      provider === undefined ? { name: top.name } : { name: top.name, initialProvider: provider },
    );
    if (top.name === "mcpApproval") {
      const props = top.props as McpApprovalPanelProps;
      const choice = answerServers(props.servers);
      if (choice !== null) props.onDone(choice);
    }
    queueMicrotask(() => overlayStack.closeTop());
  });
}

beforeEach(() => {
  emptyOverlays();
  asked = [];
  workspace = mkdtempSync(join(tmpdir(), "startup-questions-"));
  stopAnswering = answerPanelsAsTheyOpen();
  for (const name of CREDENTIAL_ENV) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});

beforeAll(() => {
  registerAllProviders();
});

afterEach(() => {
  stopAnswering();
  removeScratch(workspace);
  getProcessBroker()?.release();
  emptyOverlays();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
});

/** Resolves the launch the way boot does, then asks what it asks before the first prompt. */
async function launch(input: {
  cfg: Partial<UserConfig>;
  allCreds: CredentialsBundle;
  provider?: string;
  model?: string;
  resumedOn?: string;
  asksFolderTrust?: boolean;
}): Promise<StartupOutcome> {
  const cfg = { defaultProvider: "anthropic", ...input.cfg } as UserConfig;
  const resumeRecords = (
    input.resumedOn === undefined
      ? []
      : [{ type: "session_meta", ts: "2026-01-01T00:00:00.000Z", provider: input.resumedOn }]
  ) as Parameters<typeof resolveStartupBroker>[0]["resumeRecords"];
  const { broker, startsSignedOut, providerNamedAtLaunch } = resolveStartupBroker({
    mode: {
      kind: "interactive",
      yolo: false,
      permissionMode: null,
      resumeSessionId: null,
      resumeLatest: false,
      provider: input.provider ?? null,
      model: input.model ?? null,
      effort: null,
      thinkingDisplay: null,
      worktree: null,
      tmux: false,
    },
    cfg,
    allCreds: input.allCreds,
    resumeRecords,
    isResume: input.resumedOn !== undefined,
  });
  return await askStartupQuestions(
    {
      agent,
      turnDispatch,
      cfg,
      cwd: workspace,
      provider: broker.read().provider,
      startsSignedOut,
      providerNamedAtLaunch,
      asksFolderTrust: input.asksFolderTrust ?? false,
    },
    new Promise(() => {}),
  );
}

const deepseekOnly: CredentialsBundle = { deepseek: { apiKey: "fixture-deepseek-key" } };

describe("what a launch asks before the first prompt", () => {
  test("a first launch with nothing configured picks a theme, then signs in, one at a time", async () => {
    await launch({ cfg: {}, allCreds: {} });
    expect(asked).toEqual([{ name: "theme" }, { name: "login" }]);
  });

  test("a saved default that lost its credential, with nothing else signed in, opens the list", async () => {
    await launch({ cfg: { theme: "dark", defaultProvider: "kimi" }, allCreds: {} });
    expect(asked).toEqual([{ name: "login" }]);
  });

  test("a resumed session on a signed-out provider opens the list", async () => {
    await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly, resumedOn: "codex" });
    expect(asked).toEqual([{ name: "login" }]);
  });

  test("a signed-out provider named at launch of a resumed session opens sign-in on it", async () => {
    await launch({
      cfg: { theme: "dark" },
      allCreds: deepseekOnly,
      provider: "kimi",
      resumedOn: "codex",
    });
    expect(asked).toEqual([{ name: "login", initialProvider: "kimi" }]);
  });

  test("a provider named through a qualified --model opens its own screen", async () => {
    await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly, model: "kimi/kimi-k3" });
    expect(asked).toEqual([{ name: "login", initialProvider: "kimi" }]);
  });

  test("a signed-out default with another provider signed in opens nothing", async () => {
    await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly });
    expect(asked).toEqual([]);
  });

  test("a key only in the environment counts as signed in", async () => {
    process.env.OTHERSIDE_KIMI_API_KEY = "fixture-kimi-key";
    await launch({ cfg: { theme: "dark", defaultProvider: "kimi" }, allCreds: {} });
    expect(asked).toEqual([]);
  });

  test("a signed-out provider named at launch opens sign-in on it", async () => {
    await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly, provider: "kimi" });
    expect(asked).toEqual([{ name: "login", initialProvider: "kimi" }]);
  });

  test("a signed-in launch with a chosen theme opens nothing", async () => {
    await launch({ cfg: { theme: "dark", defaultProvider: "deepseek" }, allCreds: deepseekOnly });
    expect(asked).toEqual([]);
  });
});

describe("the order of the first questions", () => {
  test("theme, sign-in and folder trust are all asked while a slow server load is still running", async () => {
    const order: string[] = [];
    let releaseServers: () => void = () => {};
    const serversLoading = new Promise<void>((resolve) => {
      releaseServers = resolve;
    });
    const refresh = spyOn(mcpModule, "refreshMcpTools").mockImplementation(() => {
      order.push("servers-loading");
      return serversLoading;
    });
    const trust = spyOn(folderTrustPromptModule, "askFolderTrust").mockImplementation(async () => {
      order.push("trust");
      return "trust";
    });
    const stopNoting = overlayStore.subscribe(() => {
      const top = overlayStore.getState().openStack.at(-1);
      if (top !== undefined && order.at(-1) !== top.name) order.push(top.name);
    });
    try {
      const outcome = await launch({ cfg: {}, allCreds: {}, asksFolderTrust: true });
      order.push("questions-settled");
      expect(outcome.started).toBe(true);
      expect(order).toEqual(["theme", "login", "trust", "servers-loading", "questions-settled"]);

      let loaded = false;
      const folderLoaded = outcome.started ? outcome.folderLoaded : null;
      void folderLoaded?.then(() => {
        loaded = true;
      });
      await Bun.sleep(20);
      expect(loaded).toBe(false);
      releaseServers();
      await folderLoaded;
      expect(loaded).toBe(true);
    } finally {
      stopNoting();
      refresh.mockRestore();
      trust.mockRestore();
    }
  });

  test("a refused folder starts nothing and loads nothing of it", async () => {
    const refresh = spyOn(mcpModule, "refreshMcpTools");
    const trust = spyOn(folderTrustPromptModule, "askFolderTrust").mockResolvedValue("refuse");
    try {
      const outcome = await launch({
        cfg: { theme: "dark" },
        allCreds: deepseekOnly,
        asksFolderTrust: true,
      });
      expect(outcome).toEqual({ started: false, exitStatus: 1 });
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      refresh.mockRestore();
      trust.mockRestore();
    }
  });

  test("leaving during the theme choice in an untrusted folder starts nothing", async () => {
    stopAnswering();
    let closeView: () => void = () => {};
    const viewClosed = new Promise<void>((resolve) => {
      closeView = resolve;
    });
    const trust = spyOn(folderTrustPromptModule, "askFolderTrust");
    try {
      const asking = askStartupQuestions(
        {
          agent,
          turnDispatch,
          cfg: {},
          cwd: workspace,
          provider: "deepseek",
          startsSignedOut: false,
          providerNamedAtLaunch: false,
          asksFolderTrust: true,
        },
        viewClosed,
      );
      closeView();
      expect(await asking).toEqual({ started: false, exitStatus: 1 });
      expect(trust).not.toHaveBeenCalled();
    } finally {
      trust.mockRestore();
    }
  });
});

/** Declares stdio servers in the workspace's `.mcp.json`; nothing runs them in these tests. */
function declareServers(...names: string[]): void {
  const mcpServers = Object.fromEntries(
    names.map((name) => [name, { command: "/bin/echo", args: [name] }]),
  );
  writeFileSync(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers }));
}

function storedChoices(): { enabled?: string[]; disabled?: string[]; all?: boolean } {
  const path = projectSettingsPath(workspace, "local");
  if (!existsSync(path)) return {};
  const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return {
    ...(file.enabledMcpjsonServers ? { enabled: file.enabledMcpjsonServers as string[] } : {}),
    ...(file.disabledMcpjsonServers ? { disabled: file.disabledMcpjsonServers as string[] } : {}),
    ...(file.enableAllProjectMcpServers ? { all: true } : {}),
  };
}

describe("the servers a folder's .mcp.json declares", () => {
  test("are asked about after folder trust and before the prompt, then connect in this session", async () => {
    declareServers("alpha");
    const order: string[] = [];
    const refresh = spyOn(mcpModule, "refreshMcpTools").mockImplementation(async () => {
      order.push("servers-refreshed");
    });
    const trust = spyOn(folderTrustPromptModule, "askFolderTrust").mockImplementation(async () => {
      order.push("trust");
      return "trust";
    });
    const stopNoting = overlayStore.subscribe(() => {
      const top = overlayStore.getState().openStack.at(-1);
      if (top !== undefined && order.at(-1) !== top.name) order.push(top.name);
    });
    try {
      const outcome = await launch({
        cfg: { theme: "dark" },
        allCreds: deepseekOnly,
        asksFolderTrust: true,
      });
      order.push("questions-settled");
      expect(outcome.started).toBe(true);
      expect(order.indexOf("trust")).toBeLessThan(order.indexOf("mcpApproval"));
      expect(order.indexOf("mcpApproval")).toBeLessThan(order.indexOf("questions-settled"));
      expect(asked.filter(({ name }) => name === "mcpApproval")).toHaveLength(1);
      expect(storedChoices()).toEqual({ enabled: ["alpha"] });
      // The approval itself connects the server: one refresh for the folder's load, one after the answer.
      expect(order.lastIndexOf("servers-refreshed")).toBeGreaterThan(order.indexOf("mcpApproval"));
    } finally {
      stopNoting();
      refresh.mockRestore();
      trust.mockRestore();
    }
  });

  test("a later launch asks nothing about a server already answered, and asks about a new one", async () => {
    declareServers("alpha");
    const refresh = spyOn(mcpModule, "refreshMcpTools").mockResolvedValue(undefined);
    try {
      answerServers = (servers) => ({ approved: [], rejected: [...servers], approveFuture: false });
      await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly });
      expect(storedChoices()).toEqual({ disabled: ["alpha"] });

      asked = [];
      await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly });
      expect(asked).toEqual([]);

      declareServers("alpha", "beta", "gamma");
      let offered: readonly string[] = [];
      answerServers = (servers) => {
        offered = servers;
        return { approved: ["gamma"], rejected: ["beta"], approveFuture: false };
      };
      await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly });
      expect(offered).toEqual(["beta", "gamma"]);
      expect(storedChoices()).toEqual({ enabled: ["gamma"], disabled: ["alpha", "beta"] });
    } finally {
      refresh.mockRestore();
      answerServers = (servers) => ({ approved: [...servers], rejected: [], approveFuture: false });
    }
  });

  test("using every future server of the folder is kept with the approval", async () => {
    declareServers("alpha");
    const refresh = spyOn(mcpModule, "refreshMcpTools").mockResolvedValue(undefined);
    try {
      answerServers = (servers) => ({ approved: [...servers], rejected: [], approveFuture: true });
      await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly });
      expect(storedChoices()).toEqual({ enabled: ["alpha"], all: true });
    } finally {
      refresh.mockRestore();
      answerServers = (servers) => ({ approved: [...servers], rejected: [], approveFuture: false });
    }
  });

  test("a question closed without an answer saves nothing and connects nothing", async () => {
    declareServers("alpha");
    const refresh = spyOn(mcpModule, "refreshMcpTools").mockResolvedValue(undefined);
    try {
      answerServers = () => null;
      const outcome = await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly });
      expect(outcome.started).toBe(true);
      expect(storedChoices()).toEqual({});
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      refresh.mockRestore();
      answerServers = (servers) => ({ approved: [...servers], rejected: [], approveFuture: false });
    }
  });

  test("a refused folder is never asked about its servers", async () => {
    declareServers("alpha");
    const trust = spyOn(folderTrustPromptModule, "askFolderTrust").mockResolvedValue("refuse");
    try {
      await launch({ cfg: { theme: "dark" }, allCreds: deepseekOnly, asksFolderTrust: true });
      expect(asked.map(({ name }) => name)).not.toContain("mcpApproval");
      expect(storedChoices()).toEqual({});
    } finally {
      trust.mockRestore();
    }
  });
});
