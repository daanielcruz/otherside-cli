import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confineReadOnly } from "@/engine/tools/investigation/confinement.ts";
import { GitRepository } from "@/engine/tools/investigation/git.ts";
import { history } from "@/engine/tools/investigation/history.ts";
import { InvestigationScope, ToolRefusal } from "@/engine/tools/investigation/scope.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { HostileRepository } from "./hostile-repository.ts";

const base = mkdtempSync(join(tmpdir(), "otherside-investigation-history-"));
const fixture = new HostileRepository(base);
const outsideTarget = join(base, "written-by-option");
const saved = new Map<string, string | undefined>();

beforeAll(() => {
  for (const [name, value] of Object.entries(fixture.hostileEnvironment)) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
});

afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeScratch(base);
});

const identity = (argv: string[]): string[] => argv;
// Each sandboxed child compiles its profile first, a few hundred milliseconds apiece.
const SANDBOXED_TIMEOUT_MS = 30_000;
const LAYERS = [
  { name: "its own arguments and environment alone", confine: identity },
  { name: "the read-only sandbox as well", confine: confineReadOnly },
];

function inspect(root: string, confine: (argv: string[]) => string[], signal?: AbortSignal) {
  const scope = new InvestigationScope(root);
  const context = {
    scope,
    git: new GitRepository(scope, confine),
    signal: signal ?? new AbortController().signal,
  };
  return (input: Parameters<typeof history.run>[0]) => history.run(input, context);
}

async function refusal(run: Promise<string>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ToolRefusal) return error.message;
    throw error;
  }
  throw new Error("Expected the operation to refuse");
}

describe.skipIf(process.platform === "win32")("GitHistory", () => {
  test("the fixture's routes start programs for plain git", () => {
    const fired = (cwd: string, args: string[], environment?: Record<string, string>): string[] => {
      fixture.clearMarkers();
      fixture.plainGit(cwd, args, environment);
      const routes = fixture.firedRoutes();
      fixture.clearMarkers();
      return routes;
    };
    expect(fired(fixture.checkout, ["log", "-1"])).toContain("gpg");
    expect(fired(fixture.checkout, ["diff", "HEAD~2", "HEAD"])).toContain("filter");
    expect(fired(fixture.checkout, ["status"], {})).toContain("include");
    expect(fired(fixture.checkout, ["status"])).toEqual(
      expect.arrayContaining(["environment", "trace", "trace2-event"]),
    );
    expect(fired(fixture.partial, ["show", "HEAD:a.txt"], {})).toEqual(
      expect.arrayContaining(["ext-transport", "ssh", "proxy"]),
    );
    expect(fired(fixture.partial, ["show", "HEAD:a.txt"])).toEqual(
      expect.arrayContaining(["ext-transport", "environment"]),
    );
  });

  describe.each(LAYERS)("confined by $name", ({ confine }) => {
    test(
      "serves every operation and starts nothing",
      async () => {
        const before = fixture.snapshot();
        const run = inspect(fixture.checkout, confine);
        expect(await run({ operation: "diff", range: "base...HEAD", stat: true })).toBe(
          [
            " a.txt | 2 +-",
            " b.txt | 1 +",
            " 2 files changed, 2 insertions(+), 1 deletion(-)",
          ].join("\n"),
        );
        const log = (await run({ operation: "log", range: "base..HEAD" })).split("\n");
        expect(log).toHaveLength(2);
        expect(log[0]).toMatch(/^[0-9a-f]{7,} 2023-11-14 Example Author\tsigned change$/);
        expect(log[1]).toMatch(/\tchange a and add b$/);
        const patch = await run({ operation: "diff", range: "base...HEAD", paths: ["a.txt"] });
        expect(patch).toContain("-second\n+changed");
        expect(patch).not.toContain("b.txt");
        expect(await run({ operation: "changed_files", range: "base...feature" })).toBe(
          "M\ta.txt\nA\tb.txt",
        );
        const commit = await run({ operation: "commit", revision: "HEAD~1", stat: true });
        expect(commit).toContain("change a and add b");
        expect(commit).toContain(" b.txt | 1 +");
        expect(await run({ operation: "file", revision: "base", path: "a.txt" })).toBe(
          "1\tfirst\n2\tsecond",
        );
        expect(fixture.firedRoutes()).toEqual([]);
        expect(fixture.snapshot()).toEqual(before);
      },
      SANDBOXED_TIMEOUT_MS,
    );

    test(
      "fails a read of a missing blob without fetching it",
      async () => {
        const before = fixture.snapshot();
        const run = inspect(fixture.partial, confine);
        for (const input of [
          { operation: "file" as const, revision: "HEAD", path: "a.txt" },
          { operation: "diff" as const, range: "HEAD~1..HEAD" },
          { operation: "commit" as const, revision: "HEAD" },
        ])
          expect(await refusal(run(input))).toContain("Git failed");
        expect(fixture.firedRoutes()).toEqual([]);
        expect(fixture.snapshot()).toEqual(before);
      },
      SANDBOXED_TIMEOUT_MS,
    );
  });

  test.each([
    { revision: "--output=written-by-option" },
    { revision: "-cdiff.external=x" },
    { revision: "--ext-diff" },
    { revision: "--no-index" },
    { revision: "HEAD --output=x" },
    { revision: ":/change" },
    { revision: "HEAD:a.txt" },
  ])("refuses the revision $revision", async ({ revision }) => {
    const run = inspect(fixture.checkout, identity);
    expect(await refusal(run({ operation: "commit", revision }))).toContain("is not a revision");
    expect(await refusal(run({ operation: "diff", range: `${revision}..HEAD` }))).toContain(
      "is not a revision",
    );
  });

  test.each([
    { name: "an output option", paths: ["--output=written-by-option"], expected: "No changes." },
    {
      name: "--no-index with an outside path",
      paths: ["--no-index", outsideTarget],
      expected: "not a path relative",
    },
    { name: "a parent path", paths: ["../outside"], expected: "not a path relative" },
    { name: "an absolute path", paths: ["/etc/hosts"], expected: "not a path relative" },
  ])("keeps $name after the end of options", async ({ paths, expected }) => {
    const run = inspect(fixture.checkout, identity);
    const result = run({ operation: "diff", range: "base..HEAD", paths: [...paths] });
    if (expected === "No changes.") expect(await result).toBe(expected);
    else expect(await refusal(result)).toContain(expected);
    expect(existsSync(outsideTarget)).toBe(false);
    expect(existsSync(join(fixture.checkout, "written-by-option"))).toBe(false);
  });

  test("says when Git is too old to be kept from fetching, whatever was asked", async () => {
    const oldGit = (): string[] => [
      "/bin/sh",
      "-c",
      "echo 'unknown option: --no-lazy-fetch' >&2; exit 129",
    ];
    const run = inspect(fixture.checkout, oldGit);
    for (const input of [
      { operation: "commit" as const, revision: "HEAD" },
      { operation: "diff" as const, range: "base...HEAD" },
      { operation: "log" as const },
    ])
      expect(await refusal(run(input))).toContain("needs Git 2.44 or later");
  });

  test("kills the Git child when the run is cancelled", async () => {
    const stuck = join(base, "stuck");
    mkdirSync(stuck);
    Bun.spawnSync(["git", "init", "-q", stuck], { env: { PATH: process.env.PATH ?? "" } });
    rmSync(join(stuck, ".git/packed-refs"), { force: true });
    Bun.spawnSync(["mkfifo", join(stuck, ".git/packed-refs")]);
    const token = `waiting-${crypto.randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    const run = inspect(
      stuck,
      identity,
      controller.signal,
    )({ operation: "commit", revision: token });
    const pid = await waitForProcess(token);
    controller.abort(new Error("cancelled"));
    await expect(run).rejects.toThrow("cancelled");
    await Bun.sleep(50);
    expect(processAlive(pid)).toBe(false);
  });

  test.skipIf(confineReadOnly(["probe"]).length === 1)(
    "the read-only sandbox alone stops a write and the network",
    async () => {
      const listener = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data() {} },
      });
      try {
        const marker = join(base, "sandbox-marker");
        const script = `: > '${marker}'; exec 3<>/dev/tcp/127.0.0.1/${listener.port} && echo connected`;
        const control = Bun.spawnSync(["/bin/bash", "-c", script]);
        expect(control.stdout.toString()).toContain("connected");
        rmSync(marker);
        const confined = Bun.spawnSync(confineReadOnly(["/bin/bash", "-c", script]));
        expect(existsSync(marker)).toBe(false);
        expect(confined.stdout.toString()).not.toContain("connected");
      } finally {
        listener.stop(true);
      }
    },
  );
});

async function waitForProcess(token: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const listed = Bun.spawnSync(["ps", "-axo", "pid=,command="]).stdout.toString();
    const line = listed
      .split("\n")
      .find((entry) => entry.includes(token) && !entry.includes("ps -axo"));
    if (line) return Number.parseInt(line.trim(), 10);
    await Bun.sleep(20);
  }
  throw new Error("The Git child never started");
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
