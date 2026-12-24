import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const holders: ProtocolPeer[] = [];

afterEach(async () => {
  for (const holder of holders.splice(0)) await holder.close(true);
  await closeProtocolPeers();
});

const TITLES = { _meta: { "otherside/sessionTitles": true } };
const LONG_SESSION_BYTES = 256 * 1024;

function sessionFilePath(peer: ProtocolPeer, sessionId: string): string {
  const projects = join(peer.root, "config/projects");
  for (const folder of readdirSync(projects)) {
    const name = `${sessionId}.jsonl`;
    if (readdirSync(join(projects, folder)).includes(name)) return join(projects, folder, name);
  }
  throw new Error("Missing session file");
}

async function listedDetails(peer: ProtocolPeer, sessionId: string): Promise<Frame> {
  const listed = await peer.result("session/list", { cwd: peer.cwd });
  const entry = Array.isArray(listed.sessions)
    ? listed.sessions.find((session) => isRecord(session) && session.sessionId === sessionId)
    : undefined;
  if (!isRecord(entry)) throw new Error("Missing listed session");
  const meta = entry._meta;
  if (!isRecord(meta) || !isRecord(meta["otherside/session"])) throw new Error("Missing details");
  return { title: entry.title, ...meta["otherside/session"] };
}

function isTitleRequest(request: Frame): boolean {
  return JSON.stringify(request).includes("You are naming a coding session");
}

/** Two turns, so a title request the first prompt would have started is already in. */
async function twoTurns(peer: ProtocolPeer, sessionId: string): Promise<void> {
  for (const _ of [1, 2]) {
    await peer.prompt(sessionId, "hello");
    await peer.idle(sessionId);
  }
  await peer.wait(() => peer.providerRequests.length >= 2);
}

function titleUpdate(peer: ProtocolPeer, sessionId: string): Promise<Frame> {
  return peer.wait(
    (frame) =>
      frame.method === "session/update" &&
      isRecord(frame.params) &&
      frame.params.sessionId === sessionId &&
      isRecord(frame.params.update) &&
      frame.params.update.sessionUpdate === "session_info_update",
  );
}

describe("ACP session titles", () => {
  test("names a session after its first prompt and publishes the title", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, TITLES);
    const sessionId = await peer.session();

    await peer.prompt(sessionId, "hello");
    const published = await titleUpdate(peer, sessionId);
    expect(peer.providerRequests.filter(isTitleRequest)).toHaveLength(1);

    expect(published.params).toEqual({
      sessionId,
      update: { sessionUpdate: "session_info_update", title: "Fixture session title" },
    });
    expect(await listedDetails(peer, sessionId)).toMatchObject({ title: "Fixture session title" });
  });

  test("keeps the title where the listing reads it once a long session is let go", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, TITLES);
    const sessionId = await peer.session();
    const published = titleUpdate(peer, sessionId);
    await peer.prompt(sessionId, `hello ${"pasted context ".repeat(6_000)}`);
    await peer.idle(sessionId);
    await published;
    // The conversation grows long after its title, so the title is in neither bounded window.
    const path = sessionFilePath(peer, sessionId);
    const later = readFileSync(path, "utf8").trimEnd().split("\n").at(-1) ?? "";
    appendFileSync(path, `${`${later}\n`.repeat(Math.ceil(LONG_SESSION_BYTES / later.length))}`);
    expect(await listedDetails(peer, sessionId)).toMatchObject({ title: null });

    await peer.result("session/close", { sessionId });

    expect(await listedDetails(peer, sessionId)).toMatchObject({ title: "Fixture session title" });
  });

  test("keeps a held session's title listed as its conversation grows past the windows", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, TITLES);
    const sessionId = await peer.session();
    const published = titleUpdate(peer, sessionId);
    const pasted = `hello ${"pasted context ".repeat(6_000)}`;
    await peer.prompt(sessionId, pasted);
    await peer.idle(sessionId);
    await published;

    // A second long prompt carries the title line out of the tail window too.
    const sent = peer.frames.length;
    await peer.prompt(sessionId, pasted);
    await peer.wait(
      (frame) =>
        peer.frames.indexOf(frame) >= sent &&
        isRecord(frame.params) &&
        isRecord(frame.params.update) &&
        frame.params.update.sessionUpdate === "state_update" &&
        frame.params.update.state === "idle",
    );

    expect(await listedDetails(peer, sessionId)).toMatchObject({ title: "Fixture session title" });
  });

  test("asks for no title when the client did not ask for titles", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();

    await twoTurns(peer, sessionId);

    expect(peer.providerRequests.filter(isTitleRequest)).toEqual([]);
    expect(peer.updates().map((update) => update.sessionUpdate)).not.toContain(
      "session_info_update",
    );
  });

  test("never renames a resumed session that already has a conversation", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2);
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "hello");
    await peer.idle(sessionId);
    await peer.result("session/close", { sessionId });
    const titled = new ProtocolPeer({}, {}, peer.root);
    holders.push(titled);
    await titled.initialize(2, TITLES);

    await titled.result("session/resume", { sessionId, cwd: titled.cwd, mcpServers: [] });
    await twoTurns(titled, sessionId);

    expect(titled.providerRequests.filter(isTitleRequest)).toEqual([]);
  });
});

describe("ACP session update", () => {
  test("advertises the method", async () => {
    const peer = new ProtocolPeer();
    const initialized = await peer.initialize();
    expect(initialized.capabilities).toMatchObject({ _meta: { "otherside/sessionUpdate": true } });
  });

  test("tells the client that resumes a session the name its user gave it, and only that one", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2, TITLES);
    const sessionId = await peer.session();
    const published = titleUpdate(peer, sessionId);
    await peer.prompt(sessionId, "hello");
    await peer.idle(sessionId);
    await published;
    await peer.result("session/close", { sessionId });
    const resume = { sessionId, cwd: peer.cwd, mcpServers: [] };

    const generated = await peer.result("session/resume", resume);
    expect(generated._meta).not.toHaveProperty(["otherside/renamedTitle"]);
    await peer.result("session/close", { sessionId });

    // Named in another client while nobody held it.
    await peer.result("_otherside/session_update", { sessionId, title: "Named elsewhere" });
    const renamed = await peer.result("session/resume", resume);
    expect(renamed._meta).toMatchObject({ "otherside/renamedTitle": "Named elsewhere" });
  });

  test("renames, archives and unarchives a session without opening it", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.result("session/close", { sessionId });

    expect(
      await peer.result("_otherside/session_update", { sessionId, title: "  Kept name  " }),
    ).toEqual({});
    expect(await listedDetails(peer, sessionId)).toMatchObject({
      title: "Kept name",
      archived: false,
    });

    await peer.result("_otherside/session_update", { sessionId, archived: true });
    expect(await listedDetails(peer, sessionId)).toMatchObject({
      title: "Kept name",
      archived: true,
    });

    await peer.result("_otherside/session_update", { sessionId, archived: false });
    expect(await listedDetails(peer, sessionId)).toMatchObject({ archived: false });
  });

  test("publishes a rename of a session open in this agent", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();

    await peer.result("_otherside/session_update", { sessionId, title: "Kept name" });

    expect((await titleUpdate(peer, sessionId)).params).toMatchObject({
      update: { sessionUpdate: "session_info_update", title: "Kept name" },
    });
  });

  test("refuses a session another process holds and leaves its file alone", async () => {
    const peer = new ProtocolPeer();
    const holder = new ProtocolPeer({}, {}, peer.root);
    holders.push(holder);
    await peer.initialize();
    await holder.initialize();
    const sessionId = await holder.session();
    const before = JSON.stringify(holder.records(sessionId));

    const refused = await peer.request("_otherside/session_update", { sessionId, archived: true });

    expect(refused.error).toMatchObject({
      code: -32600,
      data: { reason: "live", holder: { pid: holder.child.pid, self: false } },
    });
    expect(JSON.stringify(holder.records(sessionId))).toBe(before);
    expect(await listedDetails(peer, sessionId)).toMatchObject({ archived: false });
  });

  test.each([
    [{ sessionId: "00000000-0000-4000-8000-000000000009", archived: true }, "was not found"],
    [{ sessionId: "00000000-0000-4000-8000-000000000009" }, "Give a title"],
    [{ sessionId: "00000000-0000-4000-8000-000000000009", title: "   " }, ""],
  ])("refuses %j", async (params, message) => {
    const peer = new ProtocolPeer();
    await peer.initialize();

    const refused = await peer.request("_otherside/session_update", params);

    expect(refused.error).toMatchObject({
      code: -32602,
      message: expect.stringContaining(message),
    });
  });
});
