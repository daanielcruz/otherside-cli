import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { projectSlug } from "@/kernel/std/fs/paths.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

function sessionId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;
}

/** A session started in `cwd`, stored in the folder of `storedUnder` (default: `cwd`). */
function writeSession(peer: ProtocolPeer, id: string, cwd: string, storedUnder = cwd): void {
  mkdirSync(cwd, { recursive: true });
  const folder = join(peer.root, "config/projects", projectSlug(storedUnder));
  mkdirSync(folder, { recursive: true });
  const line = serializeRecord(
    { type: "user_message", ts: "2027-01-02T03:04:05.000Z", content: "Fixture question" },
    new SessionChain(),
    { sessionId: id, cwd },
  );
  writeFileSync(join(folder, `${id}.jsonl`), `${line}\n`);
}

async function listedIds(peer: ProtocolPeer, cwd: string): Promise<unknown[]> {
  const listed = await peer.result("session/list", { cwd });
  if (!Array.isArray(listed.sessions)) throw new Error("Missing sessions");
  return listed.sessions.map((session: unknown) => (isRecord(session) ? session.sessionId : null));
}

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(
    [
      "git",
      ...["core.hooksPath=/dev/null", "commit.gpgsign=false"].flatMap((setting) => ["-c", setting]),
      ...["user.name=Fixture", "user.email=fixture@example.com"].flatMap((setting) => [
        "-c",
        setting,
      ]),
      ...args,
    ],
    {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

describe("which sessions a session/list cwd selects", () => {
  test("a parent directory selects only its own sessions, never its descendants'", async () => {
    const peer = new ProtocolPeer();
    const home = realpathSync(peer.root);
    writeSession(peer, sessionId(1), home);
    writeSession(peer, sessionId(2), join(home, "projects/alpha"));
    writeSession(peer, sessionId(3), join(home, "projects/alpha/deep"));
    await peer.initialize();

    expect(await listedIds(peer, home)).toEqual([sessionId(1)]);
    expect(await listedIds(peer, join(home, "projects"))).toEqual([]);
  });

  test("a session that moved into the folder is listed there with the directory it started in", async () => {
    const peer = new ProtocolPeer();
    const home = realpathSync(peer.root);
    const project = join(home, "project");
    writeSession(peer, sessionId(1), join(home, "elsewhere"), project);
    await peer.initialize();

    const listed = await peer.result("session/list", { cwd: project });

    expect(listed.sessions).toMatchObject([
      { sessionId: sessionId(1), cwd: join(home, "elsewhere") },
    ]);
  });

  test("folders whose paths differ only in punctuation share one store folder", async () => {
    const peer = new ProtocolPeer();
    const home = realpathSync(peer.root);
    writeSession(peer, sessionId(1), join(home, "my-app"));
    writeSession(peer, sessionId(2), join(home, "my/app"));
    await peer.initialize();

    expect(new Set(await listedIds(peer, join(home, "my-app")))).toEqual(
      new Set([sessionId(1), sessionId(2)]),
    );
  });

  test("a folder inside a repository selects the repository's checkout and its linked worktrees", async () => {
    const peer = new ProtocolPeer();
    const home = realpathSync(peer.root);
    const repository = join(home, "repository");
    const worktree = join(home, "repository-feature");
    mkdirSync(join(repository, "packages/web"), { recursive: true });
    git(repository, ["init", "-q", "-b", "main"]);
    git(repository, ["commit", "-q", "--allow-empty", "-m", "fixture"]);
    git(repository, ["worktree", "add", "-q", "-b", "feature", worktree]);
    writeSession(peer, sessionId(1), repository);
    writeSession(peer, sessionId(2), worktree);
    writeSession(peer, sessionId(3), join(repository, "packages/web"));
    writeSession(peer, sessionId(4), join(repository, "packages"));
    await peer.initialize();

    expect(new Set(await listedIds(peer, join(repository, "packages/web")))).toEqual(
      new Set([sessionId(1), sessionId(2), sessionId(3)]),
    );
    expect(new Set(await listedIds(peer, repository))).toEqual(
      new Set([sessionId(1), sessionId(2)]),
    );
  });
});
