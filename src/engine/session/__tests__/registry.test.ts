import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  claimSession,
  liveSessionEntry,
  releaseSession,
  updateSessionStatus,
} from "@/engine/session/registry.ts";
import { sessionRegistryDir } from "@/kernel/std/fs/paths.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";
const repo = resolve(import.meta.dir, "../../../..");
const holders: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const holder of holders.splice(0)) {
    holder.kill();
    await holder.exited;
  }
  releaseSession(SESSION);
});

function entryPath(): string {
  return join(sessionRegistryDir(), `${SESSION}.json`);
}

function writeEntry(entry: Record<string, unknown>): void {
  mkdirSync(sessionRegistryDir(), { recursive: true });
  writeFileSync(entryPath(), JSON.stringify({ sessionId: SESSION, cwd: "/workspace", ...entry }));
}

/** A second process that claims the session and answers once it has. */
async function startHolder(): Promise<{ process: ReturnType<typeof Bun.spawn>; answer: string }> {
  const holder = Bun.spawn(
    [process.execPath, join(import.meta.dir, "session-holder-fixture.ts"), SESSION],
    { cwd: repo, stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env },
  );
  holders.push(holder);
  const reader = holder.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return { process: holder, answer: new TextDecoder().decode(value).trim() };
}

/** A process that is running now, for entries that name its pid. */
async function startSleeper(): Promise<ReturnType<typeof Bun.spawn>> {
  const sleeper = Bun.spawn([process.execPath, "-e", "for await (const _ of process.stdin) {}"], {
    stdin: "pipe",
    stdout: "ignore",
  });
  holders.push(sleeper);
  return sleeper;
}

describe("session registry claim", () => {
  test("records the client, its name, the pid and the process start", () => {
    expect(
      claimSession({ sessionId: SESSION, cwd: "/workspace", client: "terminal", clientName: null }),
    ).toEqual({ claimed: true });
    const stored = JSON.parse(readFileSync(entryPath(), "utf8"));
    expect(stored).toMatchObject({
      pid: process.pid,
      client: "terminal",
      clientName: null,
      status: "idle",
    });
    expect(Math.abs(stored.processStartedAt - (Date.now() - process.uptime() * 1000))).toBeLessThan(
      2000,
    );
  });

  test("refuses a session another running process holds and names it", async () => {
    const holder = await startHolder();
    expect(holder.answer).toBe("claimed");

    const claim = claimSession({
      sessionId: SESSION,
      cwd: "/workspace",
      client: "terminal",
      clientName: null,
    });

    expect(claim).toMatchObject({
      claimed: false,
      holder: { pid: holder.process.pid, client: "acp", clientName: "holder" },
    });
  });

  test("takes over the session once its holder has ended", async () => {
    const holder = await startHolder();
    holder.process.kill("SIGKILL");
    await holder.process.exited;

    expect(liveSessionEntry(SESSION)).toBeNull();
    expect(existsSync(entryPath())).toBe(false);
    expect(
      claimSession({ sessionId: SESSION, cwd: "/workspace", client: "terminal", clientName: null }),
    ).toEqual({ claimed: true });
  });

  test.skipIf(process.platform === "win32")(
    "never counts a pid given to a process started at another time",
    async () => {
      const sleeper = await startSleeper();
      writeEntry({ pid: sleeper.pid, processStartedAt: 1_000, client: "acp", startedAt: 1_000 });

      expect(liveSessionEntry(SESSION)).toBeNull();
      expect(
        claimSession({
          sessionId: SESSION,
          cwd: "/workspace",
          client: "terminal",
          clientName: null,
        }),
      ).toEqual({ claimed: true });
    },
  );

  test.skipIf(process.platform === "win32")(
    "dates an entry without a process start by when it was written",
    async () => {
      const sleeper = await startSleeper();
      writeEntry({ pid: sleeper.pid, startedAt: 1_000 });
      expect(liveSessionEntry(SESSION)).toBeNull();

      writeEntry({ pid: sleeper.pid, startedAt: Date.now() + 60_000 });
      expect(liveSessionEntry(SESSION)).toMatchObject({ pid: sleeper.pid, client: null });
    },
  );

  test("never releases or rewrites another process's claim", async () => {
    const holder = await startHolder();

    releaseSession(SESSION);
    updateSessionStatus(SESSION, "/elsewhere", "busy");

    expect(JSON.parse(readFileSync(entryPath(), "utf8"))).toMatchObject({
      pid: holder.process.pid,
      cwd: expect.not.stringMatching(/elsewhere/),
      status: "idle",
    });
    expect(existsSync(entryPath())).toBe(true);
  });

  test("lets exactly one of two racing processes hold the session", async () => {
    const [first, second] = await Promise.all([startHolder(), startHolder()]);
    expect([first.answer, second.answer].sort()).toEqual(["claimed", "refused"]);
  });
});
