import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { projectSlug } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";
const repo = resolve(import.meta.dir, "../../..");
const started: ReturnType<typeof Bun.spawn>[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const child of started.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const root of roots.splice(0)) removeScratch(root);
});

function storeWithSession(): { env: Record<string, string>; path: string; cwd: string } {
  const root = mkdtempSync(join(tmpdir(), "otherside-held-resume-"));
  roots.push(root);
  const cwd = join(root, "workspace");
  const folder = join(root, "config/projects", projectSlug(cwd));
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `${SESSION}.jsonl`);
  const line = serializeRecord(
    { type: "user_message", ts: "2027-01-02T03:04:05.000Z", content: "Fixture question" },
    new SessionChain(),
    { sessionId: SESSION, cwd },
  );
  writeFileSync(path, `${line}\n`);
  const env = {
    ...process.env,
    HOME: root,
    OTHERSIDE_CONFIG_DIR: join(root, "config"),
    OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(root, "sessions"),
    NODE_ENV: "test",
  } as Record<string, string>;
  return { env, path, cwd };
}

async function holdElsewhere(env: Record<string, string>): Promise<number> {
  const holder = Bun.spawn(
    [
      process.execPath,
      join(repo, "src/engine/session/__tests__/session-holder-fixture.ts"),
      SESSION,
    ],
    { cwd: repo, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  started.push(holder);
  const reader = holder.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  if (new TextDecoder().decode(value).trim() !== "claimed") throw new Error("Holder refused");
  return holder.pid;
}

describe("resuming a session another process holds", () => {
  test("stops before writing and says how to continue in a copy", async () => {
    const { env, path } = storeWithSession();
    const pid = await holdElsewhere(env);
    const before = readFileSync(path, "utf8");

    const resumed = Bun.spawnSync(
      [process.execPath, join(repo, "src/main.ts"), "-p", "hello", "--resume", SESSION],
      { cwd: repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );

    expect(resumed.exitCode).toBe(1);
    expect(resumed.stderr.toString()).toContain(
      `Session ${SESSION} is open in holder (pid ${pid}).\nTo continue it in a copy: otherside --resume ${SESSION} --fork-session`,
    );
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});
