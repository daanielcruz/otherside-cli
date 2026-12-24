import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const repo = resolve(import.meta.dir, "../../..");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeScratch(root);
});

function isolatedStore(): { env: Record<string, string>; root: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), "otherside-startup-transcript-"));
  roots.push(root);
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const env = {
    ...process.env,
    HOME: root,
    OTHERSIDE_CONFIG_DIR: join(root, "config"),
    OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(root, "sessions"),
    OTHERSIDE_DISABLE_CRON: "1",
    OTHERSIDE_PROMPT_CACHE_DIAG: undefined,
    NODE_ENV: "test",
  } as unknown as Record<string, string>;
  return { env, root, cwd };
}

function sessionFiles(root: string): string[] {
  return (readdirSync(root, { recursive: true, encoding: "utf8" }) as string[]).filter((path) =>
    path.endsWith(".jsonl"),
  );
}

describe("a terminal run's session file", () => {
  test("is not written by a run that records no conversation turn", () => {
    const { env, root, cwd } = isolatedStore();

    const run = Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        join(repo, "src/modes/acp/__tests__/provider-fixture.ts"),
        join(repo, "src/main.ts"),
        "-p",
        "hello",
        "--provider",
        "xai",
        "--model",
        "acp-test-model",
      ],
      { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );

    expect(run.stdout.toString()).toContain("Hello world");
    expect(sessionFiles(root)).toEqual([]);
  });
});
