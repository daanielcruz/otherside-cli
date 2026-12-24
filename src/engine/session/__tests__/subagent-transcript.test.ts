import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentTranscriptPathForCwd } from "@/engine/session/paths.ts";
import { appendAgentRecordRaw } from "@/engine/session/persist.ts";
import { nowIso, type SessionRecord } from "@/engine/session/record/index.ts";
import {
  loadSubagentTranscript,
  SubagentTranscriptFollower,
} from "../transcript/subagent-transcript.ts";

let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "otherside-subagent-transcript-"));
  previous = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = root;
});

afterEach(async () => {
  if (previous === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = previous;
  await rm(root, { recursive: true, force: true });
});

describe("subagent transcript helpers", () => {
  test("reconstructs records from a sidechain transcript with isSidechain stripped", async () => {
    const ref = { cwd: join(root, "cwd"), sessionId: "s1", agentId: "fork1" };
    await appendAgentRecordRaw(ref, {
      type: "user_message",
      ts: nowIso(),
      content: "hello",
      provider: "anthropic",
      model: "claude-test",
      isSidechain: true,
    });
    await appendAgentRecordRaw(ref, {
      type: "assistant_message",
      ts: nowIso(),
      content: "hi",
      provider: "anthropic",
      model: "claude-test",
      isSidechain: true,
    });
    await appendAgentRecordRaw(ref, {
      type: "content_replacement",
      ts: nowIso(),
      kind: "tool-result",
      toolUseId: "tool-1",
      replacement: "frozen result",
      isSidechain: true,
    });

    const records = await loadSubagentTranscript({
      cwd: ref.cwd,
      sessionId: ref.sessionId,
      forkId: ref.agentId,
    });
    expect(records.map((record) => record.type)).toEqual([
      "user_message",
      "assistant_message",
      "content_replacement",
    ]);
    for (const record of records) {
      if ("isSidechain" in record) expect(record.isSidechain).not.toBe(true);
    }
    const replacement = records[2];
    if (replacement?.type !== "content_replacement") throw new Error("wrong record type");
    expect(replacement.toolUseId).toBe("tool-1");
    expect(replacement.replacement).toBe("frozen result");
  });

  test("threads parentUuid through the per-fork chain (first line null, rest linked)", async () => {
    const ref = { cwd: join(root, "cwd"), sessionId: "thread-s", agentId: "thread-fork" };
    await appendAgentRecordRaw(ref, {
      type: "user_message",
      ts: nowIso(),
      content: "a",
      provider: "anthropic",
      model: "claude-test",
      isSidechain: true,
    });
    await appendAgentRecordRaw(ref, {
      type: "assistant_message",
      ts: nowIso(),
      content: "b",
      provider: "anthropic",
      model: "claude-test",
      isSidechain: true,
    });

    const path = agentTranscriptPathForCwd(ref.cwd, ref.sessionId, ref.agentId);
    const lines = (await Bun.file(path).text())
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map(
        (line) =>
          JSON.parse(line) as { uuid: string; parentUuid: string | null; isSidechain?: boolean },
      );

    expect(lines).toHaveLength(2);
    expect(lines[0]?.isSidechain).toBe(true);
    expect(lines[0]?.parentUuid).toBeNull();
    expect(typeof lines[0]?.uuid).toBe("string");
    expect(lines[1]?.parentUuid).toBe(lines[0]?.uuid ?? "");
  });
});

describe("following a growing subagent transcript", () => {
  const ts = "2026-01-01T00:00:00.000Z";
  const forkRef = () => ({ cwd: join(root, "cwd"), sessionId: "follow-s", agentId: "follow-fork" });
  const loadRef = () => ({ cwd: join(root, "cwd"), sessionId: "follow-s", forkId: "follow-fork" });
  const path = () => agentTranscriptPathForCwd(join(root, "cwd"), "follow-s", "follow-fork");
  const write = async (...records: SessionRecord[]) => {
    for (const record of records) await appendAgentRecordRaw(forkRef(), record);
  };
  const call = (callId: string): SessionRecord => ({
    type: "tool_call",
    ts,
    call_id: callId,
    tool_name: "mcp__docs__fetch",
    args: { query: callId },
    mcpIdentity: { server: "docs", tool: "fetch" },
    isSidechain: true,
  });
  const result = (callId: string, text: string): SessionRecord => ({
    type: "tool_result",
    ts,
    call_id: callId,
    result: text,
    is_error: false,
    isSidechain: true,
  });
  const image = (data: string) => ({
    type: "image" as const,
    source: { type: "base64" as const, media_type: "image/png" as const, data },
  });

  async function expectSameAsWholeRead(follower: SubagentTranscriptFollower) {
    const followed = await follower.read();
    expect(followed).toEqual(await loadSubagentTranscript(loadRef()));
    return followed;
  }

  test("reads what a whole read reads at every step, half-written lines included", async () => {
    const follower = new SubagentTranscriptFollower(loadRef());
    expect(await follower.read()).toEqual([]);

    await write({ type: "user_message", ts, content: "survey the docs", isSidechain: true });
    await expectSameAsWholeRead(follower);

    await write(call("c1"));
    const lines = (await Bun.file(path()).text()).split("\n").filter((line) => line.length > 0);
    const resultLine = `${lines[0]?.replace('"survey the docs"', '"another prompt"')}\n`;
    const cut = Math.floor(resultLine.length / 2);
    await appendFile(path(), resultLine.slice(0, cut));
    await expectSameAsWholeRead(follower);
    await appendFile(path(), resultLine.slice(cut));
    await expectSameAsWholeRead(follower);

    for (let index = 2; index <= 40; index++) {
      await write(call(`c${index}`), result(`c${index}`, `body ${index} ✓ ${"é".repeat(index)}`));
      if (index % 7 === 0) await expectSameAsWholeRead(follower);
    }
    await write({
      type: "content_replacement",
      ts,
      kind: "tool-result",
      toolUseId: "c3",
      replacement: "moved to a file",
      isSidechain: true,
    });
    await expectSameAsWholeRead(follower);
  });

  test("keeps the records it already read instead of parsing them again", async () => {
    await write({ type: "user_message", ts, content: "start", isSidechain: true }, call("c1"));
    const follower = new SubagentTranscriptFollower(loadRef());
    const first = await follower.read();

    await write(result("c1", "done"));
    const second = await expectSameAsWholeRead(follower);
    await write(call("c2"), result("c2", "done too"));
    const third = await expectSameAsWholeRead(follower);

    expect(second).toHaveLength(first.length + 1);
    expect(third).toHaveLength(second.length + 2);
    first.forEach((record, index) => {
      expect(second[index]).toBe(record);
    });
    second.forEach((record, index) => {
      expect(third[index]).toBe(record);
    });
  });

  test("counts a complete last line that has no newline yet, as a whole read does", async () => {
    await write({ type: "user_message", ts, content: "start", isSidechain: true });
    const follower = new SubagentTranscriptFollower(loadRef());
    await follower.read();

    const line = (await Bun.file(path()).text()).trimEnd().replace('"start"', '"no newline yet"');
    await appendFile(path(), line);
    const followed = await expectSameAsWholeRead(follower);
    expect(JSON.stringify(followed)).toContain("no newline yet");

    await appendFile(path(), "\n");
    await write(result("c1", "after it"));
    await expectSameAsWholeRead(follower);
  });

  test("a first read that ends on a line with no newline yet counts that line once", async () => {
    await write({ type: "user_message", ts, content: "start", isSidechain: true });
    const line = (await Bun.file(path()).text()).trimEnd().replace('"start"', '"still open"');
    await appendFile(path(), line);
    const follower = new SubagentTranscriptFollower(loadRef());
    await expectSameAsWholeRead(follower);

    await appendFile(path(), "\n");
    await write(result("c1", "after it"));
    const followed = await expectSameAsWholeRead(follower);
    expect(JSON.stringify(followed).split("still open")).toHaveLength(2);
  });

  test("reads the whole file again when it was rewritten under the last read position", async () => {
    await write({ type: "user_message", ts, content: "first version", isSidechain: true });
    const follower = new SubagentTranscriptFollower(loadRef());
    await follower.read();

    const rewritten = (await Bun.file(path()).text()).replace("first version", "other version");
    await writeFile(path(), rewritten);
    await write(call("c1"), result("c1", "after the rewrite"));
    const followed = await expectSameAsWholeRead(follower);
    expect(JSON.stringify(followed)).toContain("other version");

    await writeFile(path(), "");
    await expectSameAsWholeRead(follower);
    await write({ type: "user_message", ts, content: "fresh start", isSidechain: true });
    await expectSameAsWholeRead(follower);
  });

  test("reads the whole file again for an appended compaction mark with preserved images", async () => {
    await write(
      { type: "user_message", ts, content: "start", isSidechain: true },
      {
        type: "compaction_mark",
        ts,
        uuid: "mark-1",
        summary_ref: "first summary",
        preservedImages: [image("AAAA")],
      },
    );
    const follower = new SubagentTranscriptFollower(loadRef());
    await expectSameAsWholeRead(follower);

    await write({
      type: "compaction_mark",
      ts,
      uuid: "mark-2",
      summary_ref: "second summary",
      preservedImages: [{ type: "image_ref", markUuid: "mark-1", index: 0 }],
    });
    const followed = await expectSameAsWholeRead(follower);
    const second = followed.at(-1);
    if (second?.type !== "compaction_mark") throw new Error("wrong record type");
    expect(second.preservedImages).toEqual([image("AAAA")]);
  });

  test("reads a file with no native line whole on every read, as its format can still change", async () => {
    const follower = new SubagentTranscriptFollower(loadRef());
    await mkdir(dirname(path()), { recursive: true });
    await writeFile(path(), `${JSON.stringify({ type: "user_message", ts, content: "plain" })}\n`);
    await expectSameAsWholeRead(follower);

    await appendFile(
      path(),
      `${JSON.stringify({ type: "assistant_message", ts, content: "plain reply" })}\n`,
    );
    await expectSameAsWholeRead(follower);

    const foreignLine = {
      type: "user",
      uuid: "foreign-1",
      parentUuid: null,
      timestamp: ts,
      isSidechain: true,
      agentId: "follow-fork",
      message: { role: "user", content: "a foreign prompt" },
    };
    await appendFile(path(), `${JSON.stringify(foreignLine)}\n`);
    const followed = await expectSameAsWholeRead(follower);
    expect(JSON.stringify(followed)).not.toContain("plain reply");
  });

  test("returns nothing once the file is gone and follows it again when it comes back", async () => {
    await write({ type: "user_message", ts, content: "start", isSidechain: true });
    const follower = new SubagentTranscriptFollower(loadRef());
    await follower.read();

    await rm(path());
    expect(await follower.read()).toEqual([]);

    await write({ type: "user_message", ts, content: "again", isSidechain: true });
    await expectSameAsWholeRead(follower);
  });
});
