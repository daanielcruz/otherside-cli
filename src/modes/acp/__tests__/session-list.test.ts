import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lastClientLine } from "@/engine/session/last-client.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { aiTitleLine, customTitleLine } from "@/engine/session/title/store.ts";
import { projectSlug } from "@/kernel/std/fs/paths.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const BASE_SECONDS = 1_800_000_000;

interface StoredSession {
  id: string;
  cwd: string;
  /** Seconds after the fixture epoch the file was last written. */
  age: number;
  records?: SessionRecord[];
  lines?: string[];
  branch?: string;
  folder?: string;
}

function sessionId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`;
}

function userMessage(content: string): SessionRecord {
  return {
    type: "user_message",
    ts: "2027-01-02T03:04:05.000Z",
    content,
    entrypoint: "interactive",
    route: { provider: "xai", model: "acp-test-model" },
  };
}

function writeSession(peer: ProtocolPeer, stored: StoredSession): string {
  const folder = join(peer.root, "config/projects", stored.folder ?? projectSlug(stored.cwd));
  mkdirSync(folder, { recursive: true });
  const chain = new SessionChain();
  const stamp = {
    sessionId: stored.id,
    cwd: stored.cwd,
    ...(stored.branch ? { gitBranch: stored.branch } : {}),
  };
  const lines = [
    ...(stored.records ?? [userMessage("hello")]).map((record) =>
      serializeRecord(record, chain, stamp),
    ),
    ...(stored.lines ?? []),
  ];
  const path = join(folder, `${stored.id}.jsonl`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  touch(path, stored.age);
  return path;
}

function touch(path: string, age: number): void {
  utimesSync(path, BASE_SECONDS + age, BASE_SECONDS + age);
}

function sessionsOf(result: Frame): Frame[] {
  if (!Array.isArray(result.sessions) || !result.sessions.every(isRecord))
    throw new Error("Missing sessions");
  return result.sessions;
}

function idsOf(result: Frame): unknown[] {
  return sessionsOf(result).map((session) => session.sessionId);
}

function detailOf(session: Frame | undefined): Frame {
  const meta = session?._meta;
  if (!isRecord(meta) || !isRecord(meta["otherside/session"]))
    throw new Error("Missing session details");
  return meta["otherside/session"];
}

function listParams(cwd: string, limit: number, cursor?: unknown): Frame {
  return { cwd, ...(cursor ? { cursor } : {}), _meta: { "otherside/list": { limit } } };
}

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(
    ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

describe("ACP session list", () => {
  test("lists each session's title, preview and details beside the fields every client reads", async () => {
    const peer = new ProtocolPeer();
    const cwd = realpathSync(peer.cwd);
    const prompt = `First line\n\n${"word ".repeat(80)}`;
    writeSession(peer, {
      id: sessionId(1),
      cwd,
      age: 10,
      branch: "feature/listing",
      records: [
        {
          type: "session_meta",
          ts: "2027-01-02T03:04:00.000Z",
          cwd,
          route: { provider: "xai", model: "acp-test-model" },
        },
        userMessage(prompt),
        {
          type: "assistant_message",
          ts: "2027-01-02T03:04:06.000Z",
          content: "Reply",
          route: { provider: "anthropic", model: "acp-test-reasoning" },
        },
      ],
      lines: [
        aiTitleLine(sessionId(1), "Generated title"),
        customTitleLine(sessionId(1), "Kept\ntitle"),
      ],
    });
    writeSession(peer, { id: sessionId(2), cwd: join(cwd, "elsewhere"), age: 20 });

    const initialized = await peer.initialize();
    expect(initialized.capabilities).toMatchObject({ _meta: { "otherside/sessionList": true } });
    const listed = await peer.result("session/list", { cwd });

    expect(listed).not.toHaveProperty("nextCursor");
    expect(sessionsOf(listed)).toEqual([
      {
        sessionId: sessionId(1),
        cwd,
        title: "Kept title",
        updatedAt: new Date((BASE_SECONDS + 10) * 1000).toISOString(),
        _meta: {
          "otherside/session": {
            createdAt: "2027-01-02T03:04:00.000Z",
            directory: cwd,
            worktree: null,
            branch: "feature/listing",
            route: { provider: "anthropic", model: "acp-test-reasoning" },
            preview: `First line ${"word ".repeat(80)}`.slice(0, 200),
            userMessages: null,
            sizeBytes: expect.any(Number),
            archived: false,
            origin: "interactive",
            live: null,
            lastClient: null,
          },
        },
      },
    ]);
  });

  test("lists a session that ran in a linked worktree under the repository's directory", async () => {
    const peer = new ProtocolPeer();
    const repository = realpathSync(peer.cwd);
    git(repository, ["init", "-q", "-b", "main"]);
    git(repository, [
      "-c",
      "user.name=Test User",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    const worktree = join(realpathSync(peer.root), "linked");
    git(repository, ["worktree", "add", "-q", "-b", "feature/linked", worktree]);
    writeSession(peer, { id: sessionId(1), cwd: worktree, age: 10 });
    writeSession(peer, {
      id: sessionId(2),
      cwd: repository,
      age: 20,
      records: [
        userMessage("entered"),
        {
          type: "worktree_state",
          ts: "2027-01-02T03:04:07.000Z",
          sessionId: sessionId(2),
          state: { originalCwd: repository, activePath: worktree, ownership: "enteredExisting" },
        },
      ],
    });
    writeSession(peer, { id: sessionId(3), cwd: join(peer.root, "unrelated"), age: 30 });
    await peer.initialize();

    const listed = await peer.result("session/list", { cwd: repository });

    expect(idsOf(listed)).toEqual([sessionId(2), sessionId(1)]);
    const [entered, linked] = sessionsOf(listed);
    expect(entered).toMatchObject({ cwd: repository });
    expect(detailOf(entered)).toMatchObject({
      directory: worktree,
      worktree: { path: worktree, branch: "feature/linked", exists: true },
    });
    expect(linked).toMatchObject({ cwd: worktree });
    expect(detailOf(linked)).toMatchObject({
      directory: worktree,
      worktree: { path: worktree, branch: "feature/linked", exists: true },
    });
  });

  test("leaves out a stored session that holds no conversation turn", async () => {
    const peer = new ProtocolPeer();
    const cwd = realpathSync(peer.cwd);
    const settings: SessionRecord = { type: "session_meta", ts: "2027-01-02T03:04:00.000Z", cwd };
    const notice: SessionRecord = {
      type: "attachment",
      ts: "2027-01-02T03:04:01.000Z",
      attachment: { type: "turn_notice", text: "x".repeat(70 * 1024), level: "notice" },
    };
    writeSession(peer, {
      id: sessionId(1),
      cwd,
      age: 10,
      records: [settings, { ...notice, attachment: { ...notice.attachment, text: "short" } }],
      lines: [lastClientLine(sessionId(1), { client: "terminal", clientName: null })],
    });
    writeSession(peer, {
      id: sessionId(2),
      cwd,
      age: 20,
      records: [settings, notice, userMessage("A question past the head window")],
    });
    await peer.initialize();

    const listed = await peer.result("session/list", { cwd });

    expect(idsOf(listed)).toEqual([sessionId(2)]);
  });

  test("lists a new session while it is open, and leaves it out once closed without a turn", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    expect(idsOf(await peer.result("session/list", { cwd: peer.cwd }))).toEqual([sessionId]);

    await peer.result("session/close", { sessionId });

    expect(idsOf(await peer.result("session/list", { cwd: peer.cwd }))).toEqual([]);
  });

  test("names the process that holds a session and marks the caller's own", async () => {
    const peer = new ProtocolPeer();
    const holder = new ProtocolPeer({}, {}, peer.root);
    await peer.initialize();
    await holder.initialize();
    const own = await peer.session();
    const held = await holder.session();

    const listed = await peer.result("session/list", { cwd: peer.cwd });

    const byId = new Map(sessionsOf(listed).map((session) => [session.sessionId, session]));
    expect(detailOf(byId.get(held)).live).toEqual({
      client: "acp",
      clientName: "test-client",
      pid: holder.child.pid,
      status: "idle",
      self: false,
    });
    expect(detailOf(byId.get(own)).live).toEqual({
      client: "acp",
      clientName: "test-client",
      pid: peer.child.pid,
      status: "idle",
      self: true,
    });
    await holder.close(true);
  });

  test("never reports a session live when its registry entry is missing or names an ended process", async () => {
    const peer = new ProtocolPeer();
    const cwd = realpathSync(peer.cwd);
    const ended = Bun.spawnSync([process.execPath, "-e", "0"]);
    writeSession(peer, { id: sessionId(1), cwd, age: 10 });
    writeSession(peer, { id: sessionId(2), cwd, age: 20 });
    mkdirSync(join(peer.root, "config/session-registry"), { recursive: true });
    writeFileSync(
      join(peer.root, "config/session-registry", `${sessionId(2)}.json`),
      JSON.stringify({
        pid: ended.pid,
        sessionId: sessionId(2),
        cwd,
        status: "busy",
        startedAt: 1,
        updatedAt: Date.now(),
      }),
    );
    await peer.initialize();

    const listed = await peer.result("session/list", { cwd });

    expect(sessionsOf(listed).map((session) => detailOf(session).live)).toEqual([null, null]);
  });

  test("keeps paging where it was when a listed session is written to between pages", async () => {
    const peer = new ProtocolPeer();
    const cwd = realpathSync(peer.cwd);
    const paths = [1, 2, 3, 4, 5].map((index) =>
      writeSession(peer, { id: sessionId(index), cwd, age: index * 10 }),
    );
    await peer.initialize();

    const first = await peer.result("session/list", listParams(cwd, 2));
    expect(idsOf(first)).toEqual([sessionId(5), sessionId(4)]);
    expect(first.nextCursor).toBe(`${(BASE_SECONDS + 40) * 1000}:${sessionId(4)}`);
    touch(paths[3] ?? "", 100);
    touch(paths[1] ?? "", 110);

    const second = await peer.result("session/list", listParams(cwd, 2, first.nextCursor));
    expect(idsOf(second)).toEqual([sessionId(3), sessionId(1)]);
    expect(second).not.toHaveProperty("nextCursor");
    expect(
      (await peer.request("session/list", listParams(cwd, 2, sessionId(4)))).error,
    ).toMatchObject({ code: -32602 });
  });

  test("fills every page but the last with sessions the directory owns", async () => {
    const peer = new ProtocolPeer();
    const cwd = realpathSync(peer.cwd);
    const owned = [1, 2, 3, 4, 5].map((index) => {
      writeSession(peer, { id: sessionId(index), cwd, age: index * 10 });
      writeSession(peer, {
        id: sessionId(index + 10),
        cwd,
        age: index * 10 + 1,
        records: [],
        lines: [aiTitleLine(sessionId(index + 10), "No directory recorded")],
      });
      writeSession(peer, {
        id: sessionId(index + 20),
        cwd: join(cwd, "other"),
        age: index * 10 + 2,
      });
      return sessionId(index);
    });
    await peer.initialize();

    const pages: unknown[][] = [];
    let cursor: unknown;
    do {
      const page = await peer.result("session/list", listParams(cwd, 2, cursor));
      pages.push(idsOf(page));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(pages).toEqual([owned.slice(3).reverse(), owned.slice(1, 3).reverse(), [owned[0]]]);
  });
});
