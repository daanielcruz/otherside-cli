import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuleStore } from "@/kernel/permissions/index.ts";
import {
  isManagedPermissionRulesOnly,
  loadRulesSync,
  saveRules,
} from "@/kernel/permissions/persist.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const TMP = mkdtempSync(join(tmpdir(), "permissions-persist-"));
const USER_DIR = join(TMP, "user");
const CWD = join(TMP, "cwd");
let isolatedEnv: IsolatedTestEnv | undefined;

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

beforeEach(() => {
  removeScratch(TMP);
  mkdirSync(USER_DIR, { recursive: true });
  mkdirSync(join(CWD, ".otherside"), { recursive: true });
  isolatedEnv = isolateTestEnv({
    root: TMP,
    homeDir: join(TMP, "home"),
    configDir: USER_DIR,
    remoteHomeDir: USER_DIR,
  });
});

afterEach(() => {
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(TMP);
});

describe("isManagedPermissionRulesOnly", () => {
  test("false when no managed settings file sets the flag", () => {
    expect(isManagedPermissionRulesOnly()).toBe(false);
  });

  test("true when managed-settings.json sets allowManagedPermissionRulesOnly", () => {
    writeJson(join(USER_DIR, "managed-settings.json"), {
      allowManagedPermissionRulesOnly: true,
    });
    expect(isManagedPermissionRulesOnly()).toBe(true);
  });
});

describe("loadRulesSync managed-only policy", () => {
  test("user allow rule bypasses nothing when policy is absent (baseline)", () => {
    writeJson(join(USER_DIR, "settings.json"), {
      permissions: { allow: ["Bash(echo *)"] },
    });

    const rules = loadRulesSync();
    expect(rules.some((r) => r.source === "userSettings")).toBe(true);
  });

  test("managed-only policy hides the user allow rule (PERM-001 regression)", () => {
    writeJson(join(USER_DIR, "managed-settings.json"), {
      allowManagedPermissionRulesOnly: true,
      permissions: { deny: ["Bash(rm -rf *)"] },
    });
    writeJson(join(USER_DIR, "settings.json"), {
      permissions: { allow: ["Bash(echo *)"] },
    });

    const rules = loadRulesSync();

    // Only policySettings-sourced rules are loaded; the userSettings
    // Bash(echo *) allow must not leak through and bypass managed policy.
    expect(rules.every((r) => r.source === "policySettings")).toBe(true);
    expect(rules.some((r) => r.source === "userSettings")).toBe(false);

    const store = new RuleStore();
    store.addAll(rules);
    // echo is not allow-listed by policy, so it is not
    // silently permitted merely because the (now-ignored) user settings
    // would have allowed it.
    expect(store.match("Bash", "echo hi")).toBe(null);
  });

  test("managed-only policy preserves its own deny/ask precedence over allow", () => {
    writeJson(join(USER_DIR, "managed-settings.json"), {
      allowManagedPermissionRulesOnly: true,
      permissions: {
        allow: ["Bash(*)"],
        deny: ["Bash(rm -rf *)"],
        ask: ["Bash(git push*)"],
      },
    });

    const rules = loadRulesSync();
    const store = new RuleStore();
    store.addAll(rules);

    // deny beats the broad policy allow
    expect(store.match("Bash", "rm -rf /")).toBe("deny");
    // ask beats the broad policy allow
    expect(store.match("Bash", "git push origin main")).toBe("ask");
    // anything else still falls through to the policy allow
    expect(store.match("Bash", "ls -la")).toBe("allow");
  });

  test("managed-only policy blocks persisting new allow rules via saveRules", async () => {
    writeJson(join(USER_DIR, "managed-settings.json"), {
      allowManagedPermissionRulesOnly: true,
    });

    const before = loadRulesSync(CWD);
    await saveRules(
      [
        ...before,
        {
          source: "userSettings",
          ruleBehavior: "allow",
          ruleValue: { toolName: "Bash", ruleContent: "echo *" },
        },
      ],
      CWD,
    );

    expect(existsSync(join(USER_DIR, "settings.json"))).toBe(false);
    expect(existsSync(join(CWD, ".otherside", "settings.json"))).toBe(false);
    expect(existsSync(join(CWD, ".otherside", "settings.local.json"))).toBe(false);

    const after = loadRulesSync(CWD);
    expect(after.some((r) => r.source === "userSettings")).toBe(false);
  });

  test("without managed-only, saveRules persists new allow rules as before", async () => {
    const before = loadRulesSync(CWD);
    await saveRules(
      [
        ...before,
        {
          source: "userSettings",
          ruleBehavior: "allow",
          ruleValue: { toolName: "Bash", ruleContent: "echo *" },
        },
      ],
      CWD,
    );

    const written = JSON.parse(readFileSync(join(USER_DIR, "settings.json"), "utf8"));
    expect(written.permissions.allow).toContain("Bash(echo *)");
  });
});

describe("approvals that name a credential", () => {
  const FAKE_KEY = "sk-ant-api03-FIXTUREFIXTUREFIXTURE";
  const rule = (ruleContent: string) => ({
    source: "localSettings" as const,
    ruleBehavior: "allow" as const,
    ruleValue: { toolName: "Bash", ruleContent },
  });

  test("are never written to a settings file; the others are", async () => {
    await saveRules(
      [
        rule(`curl -H "Authorization: Bearer ${FAKE_KEY}" https://api.example.test`),
        rule("npm test"),
      ],
      CWD,
    );
    const written = readFileSync(join(CWD, ".otherside", "settings.local.json"), "utf8");
    expect(written).not.toContain(FAKE_KEY);
    expect(written).toContain("npm test");
  });

  test("include passwords given as command options", async () => {
    await saveRules(
      [rule("mysql -u root -pFixturePass42 app"), rule("psql --password FixturePass42 app")],
      CWD,
    );
    const path = join(CWD, ".otherside", "settings.local.json");
    expect(existsSync(path) ? readFileSync(path, "utf8") : "").not.toContain("FixturePass42");
  });
});

describe("the local settings file", () => {
  test("is kept out of git by its folder's own ignore file, with no project .gitignore", async () => {
    mkdirSync(join(CWD, ".git"), { recursive: true });
    await saveRules(
      [
        {
          source: "localSettings",
          ruleBehavior: "allow",
          ruleValue: { toolName: "Bash", ruleContent: "npm test" },
        },
      ],
      CWD,
    );
    expect(existsSync(join(CWD, ".gitignore"))).toBe(false);
    expect(readFileSync(join(CWD, ".otherside", ".gitignore"), "utf8")).toBe(
      "settings.local.json\n",
    );
  });
});
