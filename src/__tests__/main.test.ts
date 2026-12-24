import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { hasLoadedCredential, resolveStartupBroker } from "@/boot/startup-broker.ts";
import { formatDirectResumeError } from "@/boot/startup-resume.ts";
import { modelsForProvider } from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import type { CliMode } from "@/modes/args.ts";
import { applyBootPreludeMargin } from "@/modes/interactive/index.ts";
import { getProcessBroker } from "@/store/app-store/broker.ts";

const savedResumeProvider = process.env.OTHERSIDE_DEVTOOLS_RESUME_PROVIDER;
const savedResumeModel = process.env.OTHERSIDE_DEVTOOLS_RESUME_MODEL;

afterEach(() => {
  restoreEnv("OTHERSIDE_DEVTOOLS_RESUME_PROVIDER", savedResumeProvider);
  restoreEnv("OTHERSIDE_DEVTOOLS_RESUME_MODEL", savedResumeModel);
  // Resolving a startup broker constructs one, and constructing one claims the process
  // registration the chrome reads before it reads the store mirror. Left claimed, the
  // last route resolved here answers for every file that runs after this one.
  getProcessBroker()?.release();
});

describe("resolveStartupBroker fresh-session default", () => {
  beforeAll(() => {
    registerAllProviders();
  });

  const baseCfg: UserConfig = {
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-5-5",
  } as unknown as UserConfig;

  const dummyAllCreds: CredentialsBundle = {
    anthropic: {
      accessToken: "dummy-token",
      refreshToken: "dummy-refresh",
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
  };

  const interactiveMode: Extract<CliMode, { kind: "interactive" }> = {
    kind: "interactive",
    yolo: false,
    permissionMode: null,
    resumeSessionId: null,
    resumeLatest: false,
    provider: null,
    model: null,
    effort: null,
    thinkingDisplay: null,
    worktree: null,
    tmux: false,
  };

  const printMode: Extract<CliMode, { kind: "print" }> = {
    kind: "print",
    prompt: "hi",
    yolo: false,
    permissionMode: null,
    outputFormat: "text",
    verbose: false,
    model: null,
    effort: null,
    provider: null,
    thinkingDisplay: null,
    resumeSessionId: null,
    resumeLatest: false,
    maxTurns: null,
    worktree: null,
    tmux: false,
  };

  it("defaults headless (print) to the 'default' permission mode", () => {
    const result = resolveStartupBroker({
      mode: printMode,
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.broker.read().permissionMode).toBe("default");
  });

  // The flag is accepted in both modes, so it has to mean the same thing in both. An
  // interactive launch that quietly ignored it would leave the session reasoning at a
  // level the reader did not ask for and the chrome faithfully reporting it.
  it("honours --effort on an interactive launch", () => {
    const result = resolveStartupBroker({
      mode: { ...interactiveMode, effort: "xhigh" },
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.broker.read().effort).toBe("xhigh");
  });

  it("ignores an effort level the catalog does not name", () => {
    const result = resolveStartupBroker({
      mode: { ...interactiveMode, effort: "ultra" },
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.broker.read().effort).not.toBe("ultra");
  });

  it("keeps interactive on accept-edits by default", () => {
    const result = resolveStartupBroker({
      mode: interactiveMode,
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.broker.read().permissionMode).toBe("accept-edits");
  });

  it("inherits cfg.effortLevel when set", () => {
    const cfgWithEffort = {
      ...baseCfg,
      effortLevel: "medium" as const,
    } as unknown as UserConfig;

    const result = resolveStartupBroker({
      mode: interactiveMode,
      cfg: cfgWithEffort,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });

    expect(result.broker.read().effort).toBe("medium");
  });

  it("falls back to old behavior (model default) when cfg.effortLevel is unset", () => {
    const cfgWithoutEffort = {
      ...baseCfg,
      effortLevel: undefined,
    } as unknown as UserConfig;

    const result = resolveStartupBroker({
      mode: interactiveMode,
      cfg: cfgWithoutEffort,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });

    expect(result.broker.read().effort).toBe("high");
  });

  it("rejects a provider without credentials", () => {
    expect(hasLoadedCredential("codex", null)).toBe(false);
  });

  describe("a signed-out default", () => {
    const signedOutEnv = [
      "OTHERSIDE_DEEPSEEK_API_KEY",
      "DEEPSEEK_API_KEY",
      "OTHERSIDE_KIMI_API_KEY",
      "KIMI_API_KEY",
      "OTHERSIDE_MINIMAX_API_KEY",
      "MINIMAX_API_KEY",
      "OTHERSIDE_OPENAI_API_KEY",
      "OPENAI_API_KEY",
      "OTHERSIDE_OPENAI_BASE_URL",
      "OTHERSIDE_ANTHROPIC_API_KEY",
      "ANTHROPIC_API_KEY",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ];
    const saved = new Map<string, string | undefined>();
    beforeEach(() => {
      for (const name of signedOutEnv) {
        saved.set(name, process.env[name]);
        delete process.env[name];
      }
    });
    afterEach(() => {
      for (const [name, value] of saved) restoreEnv(name, value);
      saved.clear();
    });
    const start = (allCreds: CredentialsBundle, provider: string | null = null) =>
      resolveStartupBroker({
        mode: { ...interactiveMode, provider },
        cfg: baseCfg,
        allCreds,
        resumeRecords: [],
        isResume: false,
      });

    it("starts on any signed-in provider, not only the first few", () => {
      expect(start({ deepseek: { apiKey: "fixture-key" } }).initialProvider).toBe("deepseek");
      expect(start({ minimax: { apiKey: "fixture-key" } }).initialProvider).toBe("minimax");
    });

    it("counts a key in the environment as signed in", () => {
      process.env.OTHERSIDE_KIMI_API_KEY = "fixture-key";
      expect(start({}).initialProvider).toBe("kimi");
    });

    it("takes the first signed-in provider in the order sign-in lists them", () => {
      const tokens = dummyAllCreds.anthropic;
      const signedIn = { deepseek: { apiKey: "fixture-key" }, codex: tokens, antigravity: tokens };
      expect(start(signedIn as unknown as CredentialsBundle).initialProvider).toBe("antigravity");
    });

    it("stays on the saved default when nothing is signed in", () => {
      expect(start({}).initialProvider).toBe("anthropic");
    });

    it("keeps a provider named at launch even when another is signed in", () => {
      expect(start({ deepseek: { apiKey: "fixture-key" } }, "codex").initialProvider).toBe("codex");
    });
  });

  it("opens Z.AI with API key credentials without requiring OAuth", () => {
    const cfgWithZai = {
      ...baseCfg,
      defaultProvider: "zai",
      defaultModel: "glm-5.2",
    } as unknown as UserConfig;

    const result = resolveStartupBroker({
      mode: { ...interactiveMode, provider: "zai" },
      cfg: cfgWithZai,
      allCreds: { zai: { apiKey: "fixture-key.fixture-secret" } },
      resumeRecords: [],
      isResume: false,
    });

    expect(result.startsSignedOut).toBe(false);
    expect(result.broker.read().provider).toBe("zai");
  });

  it("opens a saved default the catalog dropped on the provider default, unlisted", () => {
    const result = resolveStartupBroker({
      mode: interactiveMode,
      cfg: {
        ...baseCfg,
        defaultProvider: "deepseek",
        defaultModel: "deepseek-retired-1",
      } as unknown as UserConfig,
      allCreds: { deepseek: { apiKey: "dummy-key" } } as unknown as CredentialsBundle,
      resumeRecords: [],
      isResume: false,
    });

    expect(result.broker.read().model).toBe("deepseek-v4-pro");
    expect(modelsForProvider("deepseek").map((model) => model.id)).not.toContain(
      "deepseek-retired-1",
    );
  });

  it("resolves a bare family shorthand passed via --model to its catalog id", () => {
    const result = resolveStartupBroker({
      mode: { ...interactiveMode, model: "haiku" },
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.initialProvider).toBe("anthropic");
    expect(result.initialModel).toBe("claude-haiku-5-5");
  });

  it("routes a provider-qualified --model to the provider named in the flag", () => {
    const result = resolveStartupBroker({
      mode: { ...interactiveMode, model: "xai/grok-4.6" },
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.initialProvider).toBe("xai");
    expect(result.initialModel).toBe("grok-4.6");
  });

  it("lets an explicit --provider win over the prefix of a qualified --model", () => {
    const result = resolveStartupBroker({
      mode: { ...interactiveMode, provider: "anthropic", model: "xai/claude-sonnet-5-5" },
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.initialProvider).toBe("anthropic");
    expect(result.initialModel).toBe("claude-sonnet-5-5");
  });

  const recordedOnOpus = [
    {
      type: "session_meta",
      ts: "2026-07-14T00:00:00.000Z",
      cwd: "/repo",
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "xhigh",
      fastMode: false,
    },
  ] as Parameters<typeof resolveStartupBroker>[0]["resumeRecords"];

  it("a resume that names no route keeps the recorded one, unless devtools overrides it", () => {
    delete process.env.OTHERSIDE_DEVTOOLS_RESUME_PROVIDER;
    delete process.env.OTHERSIDE_DEVTOOLS_RESUME_MODEL;
    const resume = () =>
      resolveStartupBroker({
        mode: interactiveMode,
        cfg: baseCfg,
        allCreds: dummyAllCreds,
        resumeRecords: recordedOnOpus,
        isResume: true,
      });

    const persisted = resume();
    expect(persisted.initialProvider).toBe("anthropic");
    expect(persisted.initialModel).toBe("claude-opus-5-5");
    expect(persisted.broker.read().effort).toBe("xhigh");
    expect(persisted.resumedOnNamedRoute).toBe(false);

    process.env.OTHERSIDE_DEVTOOLS_RESUME_PROVIDER = "codex";
    process.env.OTHERSIDE_DEVTOOLS_RESUME_MODEL = "gpt-6-luna";
    try {
      const forced = resume();
      expect(forced.initialProvider).toBe("codex");
      expect(forced.initialModel).toBe("gpt-6-luna");
      expect(forced.broker.read().provider).toBe("codex");
    } finally {
      delete process.env.OTHERSIDE_DEVTOOLS_RESUME_PROVIDER;
      delete process.env.OTHERSIDE_DEVTOOLS_RESUME_MODEL;
    }
  });

  it("a resume that names a provider and a model continues on them", () => {
    const named = resolveStartupBroker({
      mode: { ...interactiveMode, provider: "codex", model: "gpt-6-luna" } as Extract<
        CliMode,
        { kind: "interactive" }
      >,
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: recordedOnOpus,
      isResume: true,
    });
    expect(named.initialProvider).toBe("codex");
    expect(named.initialModel).toBe("gpt-6-luna");
    expect(named.broker.read().effort).not.toBe("xhigh");
    expect(named.resumedOnNamedRoute).toBe(true);
  });

  it("a resume that names the recorded route keeps its recorded effort", () => {
    const same = resolveStartupBroker({
      mode: { ...interactiveMode, provider: "anthropic", model: "claude-opus-5-5" } as Extract<
        CliMode,
        { kind: "interactive" }
      >,
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: recordedOnOpus,
      isResume: true,
    });
    expect(same.broker.read().effort).toBe("xhigh");
    expect(same.resumedOnNamedRoute).toBe(false);
  });

  it("yolo wins over an explicit --permission-mode (bypass-first)", () => {
    const result = resolveStartupBroker({
      mode: { ...printMode, yolo: true, permissionMode: "accept-edits" },
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.broker.read().permissionMode).toBe("yolo");
  });

  it("still honors an explicit --permission-mode when yolo is not set", () => {
    const result = resolveStartupBroker({
      mode: { ...printMode, yolo: false, permissionMode: "accept-edits" },
      cfg: baseCfg,
      allCreds: dummyAllCreds,
      resumeRecords: [],
      isResume: false,
    });
    expect(result.broker.read().permissionMode).toBe("accept-edits");
  });

  describe("a resumed session's permission mode", () => {
    const recorded = (permissionMode?: string) =>
      [
        {
          type: "session_meta",
          ts: "2026-07-14T00:00:00.000Z",
          cwd: "/placeholder/project",
          provider: "anthropic",
          model: "claude-opus-5-5",
          fastMode: false,
          ...(permissionMode === undefined ? {} : { permissionMode }),
        },
      ] as Parameters<typeof resolveStartupBroker>[0]["resumeRecords"];
    const resumed = (
      resumeRecords: Parameters<typeof resolveStartupBroker>[0]["resumeRecords"],
      mode: Partial<Extract<CliMode, { kind: "interactive" }>> = {},
    ) =>
      resolveStartupBroker({
        mode: { ...interactiveMode, resumeLatest: true, ...mode },
        cfg: { ...baseCfg, defaultMode: "default" },
        allCreds: dummyAllCreds,
        resumeRecords,
        isResume: true,
      }).broker.read().permissionMode;

    it("reopens in the mode it recorded, not the saved default", () => {
      expect(resumed(recorded("yolo"))).toBe("yolo");
    });

    it("still yields to a launch flag", () => {
      expect(resumed(recorded("yolo"), { permissionMode: "accept-edits" })).toBe("accept-edits");
      expect(resumed(recorded("default"), { yolo: true })).toBe("yolo");
    });

    it("starts in the saved default when it recorded no mode", () => {
      expect(resumed(recorded())).toBe("default");
    });
  });

  describe("full access on a run nobody is watching", () => {
    const startsIn = (
      launch: CliMode & { kind: "interactive" | "print" },
      defaultMode: PermissionMode,
      resumeRecords: Parameters<typeof resolveStartupBroker>[0]["resumeRecords"] = [],
    ) => {
      const { broker } = resolveStartupBroker({
        mode: launch,
        cfg: { ...baseCfg, defaultMode },
        allCreds: dummyAllCreds,
        resumeRecords,
        isResume: resumeRecords.length > 0,
      });
      return broker.read().permissionMode;
    };

    it("starts print in accept-edits when the saved default is yolo", () => {
      expect(startsIn(printMode, "yolo")).toBe("accept-edits");
    });

    it("starts print in the mode its launch names", () => {
      expect(startsIn({ ...printMode, yolo: true }, "default")).toBe("yolo");
      expect(startsIn({ ...printMode, permissionMode: "yolo" }, "default")).toBe("yolo");
      expect(startsIn({ ...printMode, permissionMode: "default" }, "yolo")).toBe("default");
    });

    it.each([
      "accept-edits",
      "default",
    ] as const)("starts print in a saved default of %s", (defaultMode) => {
      expect(startsIn(printMode, defaultMode)).toBe(defaultMode);
    });

    it("still starts the terminal interface in a saved default of yolo", () => {
      expect(startsIn(interactiveMode, "yolo")).toBe("yolo");
    });

    it("starts print resuming a session recorded in yolo in accept-edits", () => {
      const recordedYolo = [
        {
          type: "session_meta",
          ts: "2026-07-14T00:00:00.000Z",
          cwd: "/placeholder/project",
          provider: "anthropic",
          model: "claude-opus-5-5",
          fastMode: false,
          permissionMode: "yolo",
        },
      ] as Parameters<typeof resolveStartupBroker>[0]["resumeRecords"];
      expect(startsIn({ ...printMode, resumeLatest: true }, "default", recordedYolo)).toBe(
        "accept-edits",
      );
      expect(startsIn({ ...interactiveMode, resumeLatest: true }, "default", recordedYolo)).toBe(
        "yolo",
      );
    });
  });

  it("accepts Z.AI zcodeJwtToken as credentials", () => {
    const cfgWithZai = {
      ...baseCfg,
      defaultProvider: "zai",
      defaultModel: "glm-5.2",
    } as unknown as UserConfig;

    const result = resolveStartupBroker({
      mode: { ...interactiveMode, provider: "zai" },
      cfg: cfgWithZai,
      allCreds: { zai: { zcodeJwtToken: "jwt-token" } },
      resumeRecords: [],
      isResume: false,
    });

    expect(result.startsSignedOut).toBe(false);
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("direct resume errors", () => {
  it("formats loader failures as red terminal output without a fatal prefix", () => {
    expect(
      formatDirectResumeError(new Error("No conversation found with session ID: missing")),
    ).toBe("\u001b[31mNo conversation found with session ID: missing\u001b[39m\n");
    expect(
      formatDirectResumeError(
        new Error("This session belongs to a different directory. Open /repo to resume it."),
      ),
    ).toBe(
      "\u001b[31mThis session belongs to a different directory. Open /repo to resume it.\u001b[39m\n",
    );
  });
});

describe("applyBootPreludeMargin", () => {
  it("gives a resumed (empty) prelude exactly one leading blank row", () => {
    const rows = applyBootPreludeMargin([]);
    expect(rows).toEqual([""]);
    expect(rows).toHaveLength(1);
  });

  it("leaves a fresh (non-empty) prelude unchanged", () => {
    const banner = ["  banner", "", "tagline", ""];
    expect(applyBootPreludeMargin(banner)).toBe(banner);
    expect(applyBootPreludeMargin(banner)).toEqual(banner);
  });
});
