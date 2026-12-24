import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  loadConfigSync,
  normalizeConfig,
  normalizeWorkflowSizeClass,
} from "@/kernel/config/config.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import {
  projectSettingsPath,
  readProjectSettings,
  writeProjectSettings,
} from "@/kernel/config/scope.ts";
import { updateSetting } from "@/kernel/config/update-setting.ts";
import {
  type IsolatedTestEnv,
  isolateTestEnv,
  restoreEnvVar,
} from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";
import { isWebSearchFallbackSelection } from "@/kernel/std/types/search.ts";

const TMP = mkdtempSync(join(tmpdir(), "resolver-"));
const USER_DIR = join(TMP, "user");
const CWD = join(TMP, "cwd");
let isolatedEnv: IsolatedTestEnv | undefined;
let previousPolicyDir: string | undefined;

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

beforeEach(() => {
  removeScratch(TMP);
  mkdirSync(USER_DIR, { recursive: true });
  mkdirSync(join(CWD, ".otherside"), { recursive: true });
  mkdirSync(join(TMP, "policy"), { recursive: true });
  previousPolicyDir = process.env.OTHERSIDE_POLICY_DIR;
  isolatedEnv = isolateTestEnv({
    root: TMP,
    homeDir: join(TMP, "home"),
    configDir: USER_DIR,
    remoteHomeDir: USER_DIR,
  });
  process.env.OTHERSIDE_POLICY_DIR = join(TMP, "policy");
});

afterEach(() => {
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  restoreEnvVar("OTHERSIDE_POLICY_DIR", previousPolicyDir);
  removeScratch(TMP);
});

test("reads the glm provider key as zai without changing model IDs or job order", () => {
  const saved = {
    defaultProvider: "glm",
    defaultModel: "glm-5.3",
    webSearchFallbackProvider: "glm",
    imageGenProvider: "glm",
    fastModeByProvider: { glm: true, zai: false },
    jobs: { imageParsing: ["glm/glm-5.3", "session", "zai/glm-5.3"], imageGeneration: ["glm"] },
  };
  expect(normalizeConfig(JSON.parse(JSON.stringify(saved)))).toMatchObject({
    defaultProvider: "zai",
    defaultModel: "glm-5.3",
    webSearchFallbackProvider: "zai",
    imageGenProvider: "zai",
    fastModeByProvider: { zai: false },
    jobs: { imageParsing: ["zai/glm-5.3", "session"], imageGeneration: ["zai"] },
  });
});

describe("workflow size guideline normalization", () => {
  test("keeps valid values and leaves absent or invalid values unset", () => {
    for (const value of ["unrestricted", "small", "medium", "large"] as const) {
      expect(normalizeConfig({ workflowSizeGuideline: value }).workflowSizeGuideline).toBe(value);
    }
    expect(normalizeConfig({}).workflowSizeGuideline).toBeUndefined();
    expect(normalizeWorkflowSizeClass("invalid")).toBeUndefined();
  });
});

describe("WebSearch fallback configuration", () => {
  test("keeps absent defaults and explicit DuckDuckGo or provider identities", () => {
    expect(normalizeConfig({}).webSearchFallbackProvider).toBeUndefined();
    expect(loadConfigSync().webSearchFallbackProvider).toBeUndefined();
    for (const selection of ["duckduckgo", ...PROVIDER_ID_VALUES] as const) {
      expect(isWebSearchFallbackSelection(selection)).toBe(true);
      expect(
        normalizeConfig({ webSearchFallbackProvider: selection }).webSearchFallbackProvider,
      ).toBe(selection);
    }
  });

  test.each([
    "gemini",
    "vertex",
    "gemini-3.5-flash-lite",
    "invalid",
    "",
    null,
    42,
    {},
  ])("rejects invalid selections rather than persisting a model: %j", async (selection) => {
    expect(isWebSearchFallbackSelection(selection)).toBe(false);
    writeJson(join(USER_DIR, "settings.json"), { webSearchFallbackProvider: selection });
    expect(loadConfigSync().webSearchFallbackProvider).toBeUndefined();
    await expect(updateSetting("webSearchFallbackProvider", selection as never)).rejects.toThrow();
  });

  test("persists by provider id and round-trips the explicit DuckDuckGo choice", async () => {
    await updateSetting("webSearchFallbackProvider", "antigravity");
    expect(loadConfigSync().webSearchFallbackProvider).toBe("antigravity");
    expect(resolveConfig(CWD).webSearchFallbackProvider).toBe("antigravity");
    await updateSetting("webSearchFallbackProvider", "duckduckgo");
    expect(loadConfigSync().webSearchFallbackProvider).toBe("duckduckgo");
  });

  test("is user-scoped like the other tool provider selections", async () => {
    await updateSetting("webSearchFallbackProvider", "antigravity");
    writeJson(join(CWD, ".otherside", "settings.json"), { webSearchFallbackProvider: "codex" });
    expect(resolveConfig(CWD).webSearchFallbackProvider).toBe("antigravity");
    await expect(
      updateSetting("webSearchFallbackProvider", "codex", { scope: "project", cwd: CWD }),
    ).rejects.toThrow();
  });
});

describe("resolveConfig", () => {
  test("precedence override + set-union + policy ceiling", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-5-5",
      defaultMode: "default",
      disabledMcpServers: ["a"],
    });
    writeJson(join(CWD, ".otherside", "settings.json"), {
      defaultMode: "accept-edits",
      disabledMcpServers: ["b"],
    });
    writeJson(join(CWD, ".otherside", "settings.local.json"), {
      disabledMcpServers: ["c"],
    });
    writeJson(join(USER_DIR, "managed-settings.json"), { defaultMode: "yolo" });

    const resolved = resolveConfig(CWD);

    // policy is last in precedence → its defaultMode beats the project override
    expect(resolved.defaultMode).toBe("yolo");
    // union across user + project + local, deduped
    expect(new Set(resolved.disabledMcpServers)).toEqual(new Set(["a", "b", "c"]));
    // scalar only present at user scope is untouched
    expect(resolved.defaultProvider).toBe("anthropic");
  });

  test("a saved route on a provider the product does not offer loads as the default route", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      defaultProvider: "retired-provider",
      defaultModel: "retired-model",
    });
    const defaultRoute = {
      defaultProvider: DEFAULT_CONFIG.defaultProvider,
      defaultModel: DEFAULT_CONFIG.defaultModel,
    };

    expect(loadConfigSync()).toMatchObject(defaultRoute);
    expect(resolveConfig(CWD)).toMatchObject(defaultRoute);
  });

  test("garbage value at project scope is skipped, user base wins", () => {
    writeJson(join(USER_DIR, "settings.json"), { defaultMode: "yolo" });
    writeJson(join(CWD, ".otherside", "settings.json"), { defaultMode: "garbage" });

    expect(resolveConfig(CWD).defaultMode).toBe("yolo");
  });

  test("applies the thinking-summary CLI override only to the resolved session", () => {
    writeJson(join(USER_DIR, "settings.json"), { showThinkingSummaries: false });

    expect(resolveConfig(CWD).showThinkingSummaries).toBe(false);
    expect(resolveConfig(CWD, { showThinkingSummaries: true }).showThinkingSummaries).toBe(true);
    expect(loadConfigSync().showThinkingSummaries).toBe(false);
  });
});

describe("writeProjectSettings", () => {
  test("atomically writes project settings without temp residue", () => {
    writeProjectSettings(CWD, "project", (file) => {
      file.disabledMcpServers = ["server-a", "server-b"];
      file.mcpTrustAccepted = true;
    });

    const path = projectSettingsPath(CWD, "project");
    const entries = readdirSync(join(CWD, ".otherside"));
    expect(entries.filter((entry) => entry.startsWith("settings.json.tmp."))).toEqual([]);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      disabledMcpServers: ["server-a", "server-b"],
      mcpTrustAccepted: true,
    });
    expect(readProjectSettings(CWD, "project")).toEqual({
      disabledMcpServers: ["server-a", "server-b"],
      mcpTrustAccepted: true,
    });
  });
});

describe("updateSetting", () => {
  test("user-scope write round-trips through loadConfigSync", async () => {
    await updateSetting("autoCompact", true);
    expect(loadConfigSync().autoCompact).toBe(true);
  });

  test("rejects an invalid value", async () => {
    await expect(updateSetting("autoCompact", "nope" as unknown as boolean)).rejects.toThrow();
  });

  test("effortLevel user-scope write round-trips through loadConfigSync", async () => {
    await updateSetting("effortLevel", "medium");
    expect(loadConfigSync().effortLevel).toBe("medium");
  });

  test("effortLevel rejects an invalid value", async () => {
    await expect(updateSetting("effortLevel", "nope" as never)).rejects.toThrow();
  });

  test("workflowSizeGuideline persists every value and rejects invalid values", async () => {
    for (const value of ["unrestricted", "small", "medium", "large"] as const) {
      await updateSetting("workflowSizeGuideline", value);
      expect(loadConfigSync().workflowSizeGuideline).toBe(value);
    }
    await expect(updateSetting("workflowSizeGuideline", "nope" as never)).rejects.toThrow();
  });
});
