import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { projectSettingsPath } from "@/kernel/config/scope.ts";
import { HOOK_EVENT_VALUES } from "@/kernel/hooks/events.ts";
import { wireNameFor } from "@/kernel/hooks/payload.ts";
import {
  type IsolatedTestEnv,
  isolateTestEnv,
  restoreEnvVar,
} from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const TMP = mkdtempSync(join(tmpdir(), "hooks-scope-"));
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

describe("project-scope hooks", () => {
  test.each([
    "user",
    "project",
    "local",
    "session",
    "policy",
  ] as const)("%s accepts every wire event key and nested matcher group", (scope) => {
    const hooks = Object.fromEntries(
      HOOK_EVENT_VALUES.map((event) => [
        wireNameFor(event),
        [{ matcher: "fictional", hooks: [{ type: "command", command: "fictional-hook" }] }],
      ]),
    );
    const data = { hooks };
    if (scope === "user") writeJson(join(USER_DIR, "settings.json"), data);
    if (scope === "project" || scope === "local") writeJson(projectSettingsPath(CWD, scope), data);
    if (scope === "policy") writeJson(join(TMP, "policy", "managed-settings.json"), data);
    const resolved = resolveConfig(
      CWD,
      scope === "session" ? (data as unknown as Partial<UserConfig>) : undefined,
    );
    for (const event of HOOK_EVENT_VALUES) {
      expect(resolved.hooks?.[event]).toEqual([
        { matcher: "fictional", command: "fictional-hook" },
      ]);
      if (scope === "user")
        expect(loadConfigSync().hooks?.[event]).toEqual(resolved.hooks?.[event]);
    }
  });
  test("wire and camelCase keys coexist without dropping definitions", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      hooks: {
        PreModelSwitch: [
          { matcher: "fictional", hooks: [{ type: "command", command: "fictional-one" }] },
        ],
        preModelSwitch: [{ matcher: "fictional", command: "fictional-two" }],
      },
    });
    expect(resolveConfig(CWD).hooks?.preModelSwitch).toEqual([
      { matcher: "fictional", command: "fictional-one" },
      { matcher: "fictional", command: "fictional-two" },
    ]);
  });
  test("project hooks append to the user hooks for the same event, user first", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      hooks: { preToolUse: [{ matcher: "Bash", command: "user-hook" }] },
    });
    writeJson(projectSettingsPath(CWD, "project"), {
      hooks: { preToolUse: [{ matcher: "Bash", command: "project-hook" }] },
    });

    expect(resolveConfig(CWD).hooks?.preToolUse).toEqual([
      { matcher: "Bash", command: "user-hook" },
      { matcher: "Bash", command: "project-hook" },
    ]);
  });

  test("an event only the project defines is added without disturbing user-only events", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      hooks: { stop: [{ matcher: "*", command: "user-stop" }] },
    });
    writeJson(projectSettingsPath(CWD, "project"), {
      hooks: { sessionStart: [{ matcher: "*", command: "project-start" }] },
    });

    const hooks = resolveConfig(CWD).hooks;

    expect(hooks?.stop).toEqual([{ matcher: "*", command: "user-stop" }]);
    expect(hooks?.sessionStart).toEqual([{ matcher: "*", command: "project-start" }]);
  });

  test("local settings append after project, which append after user", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      hooks: { stop: [{ matcher: "*", command: "user-stop" }] },
    });
    writeJson(projectSettingsPath(CWD, "project"), {
      hooks: { stop: [{ matcher: "*", command: "project-stop" }] },
    });
    writeJson(projectSettingsPath(CWD, "local"), {
      hooks: { stop: [{ matcher: "*", command: "local-stop" }] },
    });

    expect(
      resolveConfig(CWD).hooks?.stop?.map((entry) => "command" in entry && entry.command),
    ).toEqual(["user-stop", "project-stop", "local-stop"]);
  });

  test("a project hook keeps its own timeout while the user hook keeps the default", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      hooks: { postToolUse: [{ matcher: "Bash", command: "user-hook" }] },
    });
    writeJson(projectSettingsPath(CWD, "project"), {
      hooks: { postToolUse: [{ matcher: "Bash", command: "project-hook", timeout: 12 }] },
    });

    expect(resolveConfig(CWD).hooks?.postToolUse).toEqual([
      { matcher: "Bash", command: "user-hook" },
      { matcher: "Bash", command: "project-hook", timeout: 12 },
    ]);
  });

  test("a malformed project hooks block is skipped instead of dropping user hooks", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      hooks: { stop: [{ matcher: "*", command: "user-stop" }] },
    });
    writeJson(projectSettingsPath(CWD, "project"), { hooks: "nonsense" });

    expect(resolveConfig(CWD).hooks?.stop).toEqual([{ matcher: "*", command: "user-stop" }]);
  });
});
