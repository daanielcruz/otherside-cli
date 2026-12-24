import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateLogTag,
  generateSandboxProfile,
  macGetMandatoryDenyPatterns,
  wrapCommandWithSandboxMacOS,
} from "@/engine/sandbox/macos.ts";
import {
  containsGlobChars,
  globToRegex,
  normalizePathForSandbox,
} from "@/engine/sandbox/path-normalize.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const writeRules = (profile: string): string =>
  profile.slice(profile.indexOf("; File write"), profile.indexOf("; Pseudo-terminal") >>> 0);

describe.skipIf(process.platform !== "darwin")("the macOS sandbox command", () => {
  test("executes multiline profiles and commands without consuming comment boundaries", () => {
    const { wrapped, logTag } = wrapCommandWithSandboxMacOS({
      command:
        "# Keep the next command executable\nprintf '%s\\n' \"it's intact\"\nprintf '%s' 'con\x01trol\x7F'",
      binShell: "/bin/zsh",
      writeConfig: { allowOnly: [] },
      needsNetworkRestriction: true,
      projectDir: tmpdir(),
    });
    const result = Bun.spawnSync(["/bin/sh", "-c", wrapped], {
      env: { PATH: "/usr/bin:/bin", HOME: tmpdir() },
    });
    expect(logTag).not.toBeNull();
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("it's intact\ncontrol");
  });

  test("allows a writable fixture but still denies an excluded child", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-write-")));
    const denied = join(root, "denied");
    mkdirSync(denied);
    try {
      const { wrapped } = wrapCommandWithSandboxMacOS({
        command: `printf allowed > ${JSON.stringify(join(root, "allowed"))}\nprintf denied > ${JSON.stringify(join(denied, "blocked"))}`,
        binShell: "/bin/zsh",
        writeConfig: { allowOnly: [root], denyWithinAllow: [denied] },
        needsNetworkRestriction: true,
        projectDir: root,
      });
      const result = Bun.spawnSync(["/bin/sh", "-c", wrapped], {
        env: { PATH: "/usr/bin:/bin", HOME: root },
      });
      expect(readFileSync(join(root, "allowed"), "utf8")).toBe("allowed");
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("operation not permitted");
      expect(existsSync(join(denied, "blocked"))).toBe(false);
    } finally {
      removeScratch(root);
    }
  });
});

describe.skipIf(process.platform !== "darwin")("an owned shell started inside a sandbox", () => {
  const FIXTURE = join(import.meta.dir, "owned-shell-fixture.ts");

  for (const needsNetworkRestriction of [false, true]) {
    test(`runs when the runtime itself is sandboxed (network ${needsNetworkRestriction ? "closed" : "open"})`, () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "otherside-sandboxed-spawn-")));
      try {
        mkdirSync(join(root, "config"));
        const profile = generateSandboxProfile({
          writeConfig: { allowOnly: [root] },
          needsNetworkRestriction,
          projectDir: root,
          logTag: generateLogTag("sandboxed-spawn"),
        });
        const result = Bun.spawnSync(
          ["/usr/bin/sandbox-exec", "-p", profile, process.execPath, FIXTURE],
          {
            cwd: root,
            env: {
              ...process.env,
              TMPDIR: root,
              HOME: root,
              OTHERSIDE_CONFIG_DIR: join(root, "config"),
              NODE_ENV: "test",
            },
            timeout: 15_000,
          },
        );
        expect(result.stderr.toString()).not.toContain("Cannot establish shell ownership");
        expect(result.stdout.toString()).toBe("owned-shell-ran\n");
        expect(result.exitCode).toBe(0);
      } finally {
        removeScratch(root);
      }
    });
  }
});

describe("the macOS sandbox profile", () => {
  test("names no write rule when nothing is writable", () => {
    const profile = generateSandboxProfile({
      writeConfig: { allowOnly: [], denyWithinAllow: ["/private/tmp/ignored"] },
      needsNetworkRestriction: true,
      projectDir: "/private/tmp/project",
      logTag: "TAG",
    });
    expect(writeRules(profile).trim()).toBe("; File write");
    expect(profile).not.toContain("(allow file-write");
    expect(profile).toContain('(deny default (with message "TAG"))');
  });

  test.skipIf(process.platform === "win32")(
    "keeps every mandatory deny once a path is writable",
    () => {
      const profile = generateSandboxProfile({
        writeConfig: { allowOnly: ["/private/tmp/writable"] },
        needsNetworkRestriction: false,
        projectDir: "/private/tmp/writable",
        logTag: "TAG",
      });
      const rules = writeRules(profile);
      expect(rules).toContain('(allow file-write*\n  (subpath "/private/tmp/writable")');
      const patterns = macGetMandatoryDenyPatterns("/private/tmp/writable");
      expect(patterns.length).toBeGreaterThan(0);
      for (const pattern of patterns) {
        const path = normalizePathForSandbox(pattern, "/private/tmp/writable");
        const rule = containsGlobChars(path)
          ? `(deny file-write*\n  (regex ${JSON.stringify(globToRegex(path))})`
          : `(deny file-write*\n  (subpath ${JSON.stringify(path)})`;
        expect(rules).toContain(rule);
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "anchors protected files and relative patterns to the session's project folder",
    () => {
      const projectDir = "/private/tmp/session-project";
      const profile = generateSandboxProfile({
        writeConfig: { allowOnly: [projectDir], denyWithinAllow: ["./secrets"] },
        needsNetworkRestriction: false,
        projectDir,
        logTag: "TAG",
      });
      const rules = writeRules(profile);
      expect(rules).toContain(`(deny file-write*\n  (subpath "${projectDir}/secrets")`);
      expect(rules).toContain(`(deny file-write*\n  (subpath "${projectDir}/.git/hooks")`);
      expect(rules).not.toContain(`(subpath "${process.cwd()}/.git/hooks")`);
    },
  );
});
