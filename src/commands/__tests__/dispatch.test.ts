import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBundledSkills } from "@/engine/corpus.ts";
import type { LoadedPlugin } from "@/engine/plugins/loader.ts";
import * as plugins from "@/engine/plugins/registry.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { formatGoalStatusBar } from "@/engine/queue/runtime.ts";
import {
  _resetGoalsForTesting,
  getActiveGoal,
  restoreGoalFromRecords,
} from "@/engine/queue/state.ts";
import { loadSessionForResume, Session, sessionPathForCwd } from "@/engine/session/index.ts";
import * as skillsRegistry from "@/engine/skills/registry.ts";
import { loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  _resetAutoMemorySessionForTesting,
  isSessionMemoryEnabled,
} from "@/kernel/storage/memory/session-toggle.ts";
import {
  dispatch,
  isLocalCommandInput,
  listCompletions,
  looksLikeCommand,
  lookup,
  slashCommandName,
} from "../dispatch.ts";
import type { SlashContext } from "../types.ts";

let useMock = false;
let lastUpdatedConfig: Partial<UserConfig> | null = null;

function expectLastUpdatedConfig(expected: Partial<UserConfig>): void {
  expect(lastUpdatedConfig).toEqual(expected);
}

const { updateConfig: realUpdateConfig, ...otherConfig } = await import(
  "@/kernel/config/config.ts"
);

mock.module("@/kernel/config/config.ts", () => {
  return {
    ...otherConfig,
    updateConfig: (mutator: (cfg: UserConfig) => void) => {
      if (useMock) {
        const cfg = {} as UserConfig;
        mutator(cfg);
        lastUpdatedConfig = cfg;
        return Promise.resolve(cfg);
      }
      return realUpdateConfig(mutator);
    },
  };
});

describe("dispatch unknown commands", () => {
  it("validates looksLikeCommand correctly", () => {
    expect(looksLikeCommand("agn")).toBe(true);
    expect(looksLikeCommand("usr/bin")).toBe(false);
    expect(looksLikeCommand("")).toBe(false);
    expect(looksLikeCommand("cmd-name")).toBe(true);
    expect(looksLikeCommand("cmd_name")).toBe(true);
    expect(looksLikeCommand("cmd:name")).toBe(true);
    expect(looksLikeCommand("plugin@marketplace:cmd")).toBe(true);
    expect(looksLikeCommand("cmd.name")).toBe(false);
  });

  it("handles unknown commands without suggestions", async () => {
    const dummyCtx = {} as SlashContext;
    const result = await dispatch("/xyzqwe", dummyCtx);
    expect(result.kind).toBe("unknown");
    expect(result.feedback).toBe("Unknown command: /xyzqwe");
  });

  it("handles unknown commands with suggestions", async () => {
    const dummyCtx = {} as SlashContext;
    const result = await dispatch("/exi", dummyCtx);
    expect(result.kind).toBe("unknown");
    expect(result.feedback).toBe("Unknown command: /exi. Did you mean /exit?");
  });

  it("appends arguments warning for unknown skills", async () => {
    const dummyCtx = {} as SlashContext;
    const result = await dispatch("/exi some args", dummyCtx);
    expect(result.kind).toBe("unknown");
    expect(result.feedback).toBe(
      "Unknown command: /exi. Did you mean /exit?\nArgs from unknown skill: some args",
    );
  });

  it("bypasses local intercept and sets shouldQuery for path-like commands", async () => {
    const dummyCtx = {} as SlashContext;
    const result = await dispatch("/tmp/otherside-dispatch-fixture", dummyCtx);
    expect(result.kind).toBe("unknown");
    expect(result.shouldQuery).toBe(true);
  });

  it("bypasses local intercept and sets shouldQuery for commands failing looksLikeCommand", async () => {
    const dummyCtx = {} as SlashContext;
    const result = await dispatch("/usr/bin", dummyCtx);
    expect(result.kind).toBe("unknown");
    expect(result.shouldQuery).toBe(true);
  });
});

describe("local command input", () => {
  it("names the command a slash submission runs", () => {
    expect(slashCommandName("  /help me")).toBe("help");
    expect(slashCommandName("/fixture-unknown-command")).toBe("fixture-unknown-command");
  });

  it("treats a path at the start of a prompt as a message", () => {
    expect(slashCommandName("/fixture-workspace/app broke the build")).toBeNull();
    const rootEntry = readdirSync("/").find((name) => looksLikeCommand(name) && !lookup(name));
    if (rootEntry === undefined) throw new Error("no command-shaped root entry to probe");
    expect(slashCommandName(`/${rootEntry} is full`)).toBeNull();
  });

  it("counts shell lines and slash commands as local, prompts as model input", () => {
    expect(isLocalCommandInput("!git status")).toBe(true);
    expect(isLocalCommandInput("/help")).toBe(true);
    expect(isLocalCommandInput("/fixture-workspace/app broke the build")).toBe(false);
    expect(isLocalCommandInput("fix the build")).toBe(false);
  });
});

describe("slash command hints", () => {
  it("keeps every autocomplete hint concise, the bundled skills' included", () => {
    const prior = skillsRegistry.snapshot();
    skillsRegistry.clear();
    try {
      expect(registerBundledSkills()).toBeGreaterThan(0);
      const commands = listCompletions("");
      expect(commands.length).toBeGreaterThan(0);
      for (const command of commands) {
        const maxWords = command.name === "fork" ? 9 : 7;
        expect({
          name: command.name,
          words: command.description.split(/\s+/).length <= maxWords,
        }).toEqual({ name: command.name, words: true });
      }
    } finally {
      skillsRegistry.replaceSnapshot(prior);
    }
  });
});

describe("goal command persistence", () => {
  let base: string;
  let previousConfigDir: string | undefined;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "goal-persistence-"));
    previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    _resetGoalsForTesting();
  });

  afterEach(() => {
    _resetGoalsForTesting();
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(base);
  });

  it("writes an unmet goal status attachment to the transcript", async () => {
    const session = new Session("goal-write-session", base);

    await dispatch("/goal tests pass", { session } as SlashContext);

    const lines = readFileSync(sessionPathForCwd(base, session.id), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const written = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(written.type).toBe("attachment");
    expect(written.attachment).toEqual({
      type: "goal_status",
      condition: "tests pass",
      met: false,
      sentinel: true,
    });
  });

  it("restores the goal badge after reconstructing the session from disk", async () => {
    const session = new Session("goal-resume-session", base);
    await dispatch("/goal release is ready", { session } as SlashContext);
    _resetGoalsForTesting();

    const { records } = await loadSessionForResume(session.id, base);
    const restored = restoreGoalFromRecords(session.id, records);

    expect(getActiveGoal(session.id)).toBe(restored);
    expect(restored?.condition).toBe("release is ready");
    const setAt = restored!.setAt;
    expect(formatGoalStatusBar(restored!, setAt)).toBe("◎ /goal active");
    expect(formatGoalStatusBar(restored!, setAt + 3_000)).toBe("◎ /goal active (3s)");
    expect(formatGoalStatusBar(restored!, setAt + 5 * 60_000)).toBe("◎ /goal active (5m)");
    expect(formatGoalStatusBar(restored!, setAt + 90 * 60_000)).toBe("◎ /goal active (1h)");
  });

  it("opens the goal panel for a bare /goal and writes nothing", async () => {
    const session = new Session("goal-panel-session", base);
    const opened: string[] = [];
    const context = {
      session,
      openOverlay: (name: string) => opened.push(name),
    } as unknown as SlashContext;

    const result = await dispatch("/goal", context);

    expect(result.kind).toBe("panel");
    expect(opened).toEqual(["goal"]);
    expect(existsSync(sessionPathForCwd(base, session.id))).toBe(false);
  });

  it("writes a terminal marker when the goal is cleared", async () => {
    const session = new Session("goal-clear-session", base);
    const context = { session } as SlashContext;
    await dispatch("/goal tests pass", context);
    await dispatch("/goal clear", context);
    _resetGoalsForTesting();

    const { records } = await loadSessionForResume(session.id, base);
    const latest = records.at(-1);

    expect(latest).toMatchObject({
      type: "attachment",
      attachment: {
        type: "goal_status",
        condition: "tests pass",
        met: true,
        sentinel: true,
      },
    });
    expect(restoreGoalFromRecords(session.id, records)).toBeUndefined();
  });
});

describe("config toggles via slash", () => {
  let configDir: string;
  const previous = process.env.OTHERSIDE_CONFIG_DIR;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "slash-toggles-"));
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    restoreEnvVar("OTHERSIDE_CONFIG_DIR", previous);
    removeScratch(configDir);
  });

  it("toggles parallel tasks and accepts explicit on/off", async () => {
    const off = { config: { parallelTasks: false } } as SlashContext;
    expect((await dispatch("/parallel", off)).feedback).toBe("Parallel tasks enabled");
    expect(loadConfigSync().parallelTasks).toBe(true);

    const on = { config: { parallelTasks: true } } as SlashContext;
    expect((await dispatch("/parallel off", on)).feedback).toBe("Parallel tasks disabled");
    expect(loadConfigSync().parallelTasks).toBe(false);

    expect((await dispatch("/parallel invalid", off)).feedback).toBe("Usage: /parallel [on|off]");
    expect(loadConfigSync().parallelTasks).toBe(false);
  });
});

describe("handleModel via dispatch", () => {
  beforeAll(() => {
    registerAllProviders();
  });

  it("parses qualified provider/model arguments without registering a literal slash model id", async () => {
    const dummyCtx = {
      broker: {
        read: () => ({
          model: "gemini-4-carbon",
          provider: "antigravity",
          effort: "medium" as const,
        }),
        dispatch: () => {},
      },
    } as unknown as SlashContext;

    const sameProvider = await dispatch("/model antigravity/gemini-4-hydrogen", dummyCtx);
    expect(sameProvider.feedback).toBe("Set model to Gemini 4 Hydrogen");
    expect(sameProvider.pendingChange).toEqual({
      kind: "set_model",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      requestedModel: "antigravity/gemini-4-hydrogen",
      persistDefault: true,
    });

    const crossProvider = await dispatch("/model deepseek/deepseek-flash", dummyCtx);
    expect(crossProvider.feedback).toBe("Set model to DeepSeek V4.1 Flash");
    expect(crossProvider.pendingChange).toEqual({
      kind: "set_model",
      provider: "deepseek",
      model: "deepseek-flash",
      requestedModel: "deepseek/deepseek-flash",
      persistDefault: true,
    });
  });
});

describe("handleEffort via dispatch", () => {
  beforeAll(() => {
    registerAllProviders();
  });

  afterEach(() => {
    useMock = false;
  });

  it("persists effortLevel on valid-level branch and returns new feedback", async () => {
    const dummyCtx = {
      broker: {
        read: () => ({
          model: "claude-opus-5-5",
          provider: "anthropic",
          effort: "high" as const,
        }),
        dispatch: () => {},
      },
    } as unknown as SlashContext;

    lastUpdatedConfig = null;
    useMock = true;
    const result = await dispatch("/effort medium", dummyCtx);

    expect(result.kind).toBe("panel");
    expect(result.feedback).toBe(
      "Set effort level to medium (saved as your default for new sessions): Balanced approach with standard implementation and testing",
    );
    expect(result.pendingChange).toEqual({ kind: "set_effort", effort: "medium" });
    expectLastUpdatedConfig({ effortLevel: "medium" });
  });

  it("clears effortLevel on auto/unset", async () => {
    const dummyCtx = {
      broker: {
        read: () => ({
          model: "claude-opus-5-5",
          provider: "anthropic",
          effort: "low" as const,
        }),
        dispatch: () => {},
      },
    } as unknown as SlashContext;

    lastUpdatedConfig = null;
    useMock = true;
    const result = await dispatch("/effort auto", dummyCtx);

    expect(result.kind).toBe("panel");
    expect(result.feedback).toBe("Effort level set to auto");
    expect(result.pendingChange).toEqual({ kind: "set_effort", effort: "high" });
    expectLastUpdatedConfig({});
  });

  it("turns ultracode on for this session without saving it as a default", async () => {
    const dummyCtx = {
      broker: {
        read: () => ({
          model: "claude-opus-5-5",
          provider: "anthropic",
          effort: "high" as const,
        }),
        dispatch: () => {},
      },
      config: {
        enableWorkflows: true,
      },
    } as unknown as SlashContext;

    lastUpdatedConfig = null;
    useMock = true;
    const result = await dispatch("/effort ultracode", dummyCtx);

    expect(result.kind).toBe("panel");
    expect(result.pendingChange).toEqual({ kind: "set_ultracode", enabled: true });
    expect(result.feedback).toBe(
      "Ultracode on (this session only): dynamic workflows on every task. Effort stays high.",
    );
    expect(lastUpdatedConfig).toBeNull();
  });

  it("accepts explicit ultracode off without writing settings", async () => {
    const context = {
      broker: {
        read: () => ({ model: "claude-opus-5-5", provider: "anthropic", effort: "high" }),
      },
      config: { enableWorkflows: false },
    } as unknown as SlashContext;
    lastUpdatedConfig = null;
    useMock = true;
    const result = await dispatch("/effort ultracode off", context);
    expect(result.pendingChange).toEqual({ kind: "set_ultracode", enabled: false });
    expect(result.feedback).toBe("Ultracode off.");
    expect(lastUpdatedConfig).toBeNull();
  });

  it("uses the model's own levels in usage and rejects unsupported levels", async () => {
    const context = {
      broker: {
        read: () => ({ model: "gemini-4-carbon", provider: "antigravity", effort: "medium" }),
      },
      config: { enableWorkflows: true },
    } as unknown as SlashContext;
    expect((await dispatch("/effort help", context)).feedback).toBe(
      "Usage: /effort [low|medium|high|auto|ultracode [on|off]]",
    );
    const result = await dispatch("/effort max", context);
    expect(result.pendingChange).toBeUndefined();
    expect(result.feedback).toContain("Available: low, medium, high.");
  });
});

describe("toggle-memory via dispatch", () => {
  afterEach(() => {
    _resetAutoMemorySessionForTesting();
  });

  it("flips the session override and reports the new state", async () => {
    const dummyCtx = {} as SlashContext;
    const initial = isSessionMemoryEnabled();

    const flipped = await dispatch("/toggle-memory", dummyCtx);
    expect(flipped.kind).toBe("toggle");
    expect(isSessionMemoryEnabled()).toBe(!initial);
    expect(flipped.feedback).toBe(
      !initial ? "Auto memory enabled for this session" : "Auto memory disabled for this session",
    );

    const restored = await dispatch("/toggle-memory", dummyCtx);
    expect(isSessionMemoryEnabled()).toBe(initial);
    expect(restored.feedback).toBe(
      initial ? "Auto memory enabled for this session" : "Auto memory disabled for this session",
    );
  });
});

describe("plugin commands via dispatch", () => {
  afterEach(() => {
    useMock = false;
    plugins.clear();
  });

  it("registers reload and marketplace command surfaces", () => {
    expect(lookup("reload")?.name).toBe("reload");
    expect(lookup("reload-plugins")).toBeUndefined();
    expect(lookup("marketplace")?.name).toBe("marketplace");
  });

  it("routes marketplace commands independently from the plugin panel", async () => {
    const result = await dispatch("/marketplace list", {} as SlashContext);
    expect(result.kind).toBe("instant");
    expect(result.feedback).toMatch(/marketplaces/i);
  });

  it("opens the plugin panel for /plugins without arguments", async () => {
    const opened: string[] = [];
    const result = await dispatch("/plugins", {
      openOverlay: (name: string) => {
        opened.push(name);
      },
    } as unknown as SlashContext);

    expect(result.kind).toBe("panel");
    expect(result.feedback).toBeUndefined();
    expect(opened).toEqual(["plugins"]);
  });

  it("persists plugin toggles and reports that a reload is required", async () => {
    const plugin: LoadedPlugin = {
      name: "demo-plugin",
      path: "/plugins/demo-plugin",
      source: "test",
      manifest: { name: "demo-plugin" },
    };
    plugins.register(plugin);
    useMock = true;

    const opened: string[] = [];
    const { peekPendingPluginCommandResult, clearPendingPluginCommandResult } = await import(
      "@/ui/panels/plugins/command-result.ts"
    );
    clearPendingPluginCommandResult();
    const result = await dispatch("/plugin disable demo-plugin", {
      openOverlay: (name: string) => {
        opened.push(name);
      },
    } as unknown as SlashContext);

    // Mutating /plugin commands open the panel with feedback inside it.
    expect(result.kind).toBe("panel");
    expect(result.feedback).toBeUndefined();
    expect(opened).toEqual(["plugins"]);
    expect(peekPendingPluginCommandResult()).toBe(
      "Disabled plugin demo-plugin@test. Run /reload to activate.",
    );
    expect(plugins.isEnabled("demo-plugin")).toBe(false);
    expect(plugins.isRuntimeEnabled("demo-plugin")).toBe(true);
    clearPendingPluginCommandResult();
  });

  it("accepts canonical plugin targets after typed lookup", async () => {
    plugins.register({
      name: "canonical",
      path: "/plugins/canonical",
      source: "market",
      manifest: { name: "canonical" },
    });
    useMock = true;
    const { consumePendingPluginCommandResult, clearPendingPluginCommandResult } = await import(
      "@/ui/panels/plugins/command-result.ts"
    );
    clearPendingPluginCommandResult();
    const result = await dispatch("/plugin disable canonical@market", {
      openOverlay: () => {},
    } as unknown as SlashContext);
    expect(result.kind).toBe("panel");
    expect(consumePendingPluginCommandResult()).toBe(
      "Disabled plugin canonical@market. Run /reload to activate.",
    );
  });

  it("propagates sorted bare-name ambiguity to enable/disable/uninstall panel feedback", async () => {
    plugins.register({
      name: "shared",
      path: "/plugins/shared-alpha",
      source: "alpha",
      manifest: { name: "shared" },
    });
    plugins.register({
      name: "shared",
      path: "/plugins/shared-zeta",
      source: "zeta",
      manifest: { name: "shared" },
    });

    const { consumePendingPluginCommandResult, clearPendingPluginCommandResult } = await import(
      "@/ui/panels/plugins/command-result.ts"
    );
    const expected = 'Plugin "shared" is ambiguous. Choose one: shared@alpha, shared@zeta';
    for (const subcommand of ["enable", "disable", "uninstall"]) {
      clearPendingPluginCommandResult();
      const result = await dispatch(`/plugin ${subcommand} shared`, {
        openOverlay: () => {},
      } as unknown as SlashContext);
      expect(result.kind).toBe("panel");
      expect(consumePendingPluginCommandResult()).toBe(expected);
    }
  });

  it("opens all mutating plugin subcommands with their feedback in the panel", async () => {
    const { consumePendingPluginCommandResult, clearPendingPluginCommandResult } = await import(
      "@/ui/panels/plugins/command-result.ts"
    );

    for (const subcommand of ["install", "update", "enable", "disable", "uninstall", "remove"]) {
      clearPendingPluginCommandResult();
      const opened: string[] = [];
      const result = await dispatch(`/plugin ${subcommand}`, {
        openOverlay: (name: string) => {
          opened.push(name);
        },
      } as unknown as SlashContext);

      expect(result.kind).toBe("panel");
      expect(result.feedback).toBeUndefined();
      expect(opened).toEqual(["plugins"]);
      expect(consumePendingPluginCommandResult()).toMatch(/^Usage: \/plugin/);
    }
  });

  it("keeps non-mutating plugin list commands on the transcript path", async () => {
    for (const command of ["/plugin list", "/plugin marketplace list"]) {
      const opened: string[] = [];
      const result = await dispatch(command, {
        openOverlay: (name: string) => {
          opened.push(name);
        },
      } as unknown as SlashContext);

      expect(result.kind).toBe("instant");
      expect(result.feedback).toMatch(/No plugins installed|Installed plugins|marketplaces/i);
      expect(opened).toEqual([]);
    }
  });
});
