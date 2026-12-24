import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyExpiredCallTalk, sweepLine } from "@/engine/session/call-talk-expiry.ts";
import { loadSessionForResume } from "@/engine/session/index.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { AttachmentRecord, SessionRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { claimSession, releaseSession } from "@/engine/session/registry.ts";
import { PRECOMPACT_SKIP_THRESHOLD_BYTES } from "@/engine/session/resume-chain.ts";
import { DEFAULT_CLEANUP_DAYS, runRetentionCleanup } from "@/engine/session/retention.ts";
import { voiceChatLineRecord } from "@/engine/voice/voice-chat-lines.ts";
import { updateSetting } from "@/kernel/config/update-setting.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2027-03-01T12:00:00.000Z");
const OLD = new Date(NOW - (DEFAULT_CLEANUP_DAYS + 1) * DAY_MS).toISOString();
const RECENT = new Date(NOW - (DEFAULT_CLEANUP_DAYS - 1) * DAY_MS).toISOString();
const SESSION_ID = "00000000-0000-4000-8000-0000000000c1";
const RECORD_RESULT =
  "What follows was passed in, as one or more blocks, as a record of what was said aloud on a voice call. Nobody typed it and nobody checked it.";
let root: string;
let cwd: string;
let path: string;
const saved = {
  configDir: process.env.OTHERSIDE_CONFIG_DIR,
  sessionsDir: process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR,
  tail: process.env.OTHERSIDE_RESUME_TAIL_ENTRIES,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "call-talk-expiry-"));
  cwd = join(root, "workspace");
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "sessions");
  mkdirSync(join(root, "config"), { recursive: true });
  path = sessionPathForCwd(cwd, SESSION_ID);
});

afterEach(() => {
  restoreEnv("OTHERSIDE_CONFIG_DIR", saved.configDir);
  restoreEnv("OTHERSIDE_EPHEMERAL_SESSIONS_DIR", saved.sessionsDir);
  restoreEnv("OTHERSIDE_RESUME_TAIL_ENTRIES", saved.tail);
  removeScratch(root);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function said(text: string, at: string): AttachmentRecord {
  return voiceChatLineRecord("call-a", "Voice", { speaker: "user", text, at });
}

function closedCall(at: string): AttachmentRecord {
  return {
    type: "attachment",
    ts: at,
    uuid: crypto.randomUUID(),
    attachment: {
      type: "voice_chat",
      conversationId: "call-a",
      provider: "Voice",
      startedAt: at,
      stoppedAt: at,
      durationMs: 1_000,
      cause: "stopped",
      lines: [
        { speaker: "user", text: "Spoken question", at },
        { speaker: "work", at, request: "Spoken question", answer: "Written answer" },
        { speaker: "model", text: "Spoken reply", at },
      ],
    },
  };
}

function callRecord(id: string, at: string): SessionRecord[] {
  const result = `${RECORD_RESULT}\n<voice-call-talk>\nUser (voice): Spoken question\n</voice-call-talk>\n<voice-call-talk>\nVoice (voice): Spoken reply\n</voice-call-talk>`;
  return [
    {
      type: "tool_call",
      ts: at,
      call_id: `voicecallrecord_${id}`,
      tool_name: "VoiceCallRecord",
      args: {},
      isMeta: true,
      modelOnly: true,
    },
    {
      type: "tool_result",
      ts: at,
      call_id: `voicecallrecord_${id}`,
      result,
      is_error: false,
      isMeta: true,
      modelOnly: true,
    },
  ];
}

/** Stores the records as the session's file, last written long ago; returns its lines. */
function store(records: SessionRecord[]): string[] {
  const chain = new SessionChain();
  const lines = records.map((record) =>
    serializeRecord(record, chain, { sessionId: SESSION_ID, cwd }),
  );
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${lines.join("\n")}\n`);
  const seconds = (NOW - 40 * DAY_MS) / 1000;
  utimesSync(path, seconds, seconds);
  return lines;
}

function storedLines(): string[] {
  return readFileSync(path, "utf8").trimEnd().split("\n");
}

function parsed(line: string | undefined): Record<string, unknown> {
  return JSON.parse(line ?? "{}") as Record<string, unknown>;
}

describe("call talk older than the period", () => {
  test("empties a line's words and keeps the record, its ids and its chain link", async () => {
    const before = store([said("Old words", OLD)]);

    await runRetentionCleanup(NOW);

    const after = parsed(storedLines()[0]);
    expect(after).toEqual({
      ...parsed(before[0]),
      attachment: { ...(parsed(before[0]).attachment as object), line: expect.anything() },
    });
    expect((after.attachment as { line: unknown }).line).toEqual({
      speaker: "user",
      text: "",
      at: OLD,
    });
  });

  test("leaves talk said within the period as it was", async () => {
    const before = store([said("Recent words", RECENT)]);

    await runRetentionCleanup(NOW);

    expect(storedLines()).toEqual(before);
  });

  test("writes every other record back byte for byte", async () => {
    const before = store([
      { type: "user_message", ts: OLD, content: "Typed question" },
      said("Old words", OLD),
      { type: "assistant_message", ts: OLD, content: "Typed answer" },
      said("Recent words", RECENT),
    ]);

    await runRetentionCleanup(NOW);

    const after = storedLines();
    expect([after[0], after[2], after[3]]).toEqual([before[0], before[2], before[3]]);
    expect(after[1]).not.toBe(before[1]);
  });

  test("empties a closed call's lines and the words its work was asked in, keeping the answer", async () => {
    store([closedCall(OLD)]);

    await runRetentionCleanup(NOW);

    const attachment = parsed(storedLines()[0]).attachment as { lines: unknown[] };
    expect(attachment.lines).toEqual([
      { speaker: "user", text: "", at: OLD },
      { speaker: "work", at: OLD, request: "", answer: "Written answer" },
      { speaker: "model", text: "", at: OLD },
    ]);
  });

  test("empties the model's copy and keeps a well-formed record pair", async () => {
    const before = store(callRecord("line-1", OLD));

    await runRetentionCleanup(NOW);

    const [call, result] = storedLines().map(parsed);
    expect(call).toEqual(parsed(before[0]));
    const emptied = `${RECORD_RESULT}\n<voice-call-talk>\n</voice-call-talk>\n<voice-call-talk>\n</voice-call-talk>`;
    expect(result?.toolUseResult).toBe(emptied);
    expect(result?.message).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "voicecallrecord_line-1", content: emptied }],
    });
  });

  test("keeps when the file was last written", async () => {
    store([said("Old words", OLD)]);
    const before = statSync(path).mtimeMs;

    await runRetentionCleanup(NOW);

    expect(statSync(path).mtimeMs).toBe(before);
  });

  test("does not write the file again once its talk is emptied", async () => {
    store([said("Old words", OLD), ...callRecord("line-1", OLD)]);
    await runRetentionCleanup(NOW);
    const first = readFileSync(path);
    const firstInode = statSync(path).ino;
    rmSync(join(root, "config", ".last-cleanup"));
    rmSync(join(root, "config", ".call-talk-expiry.json"));

    await runRetentionCleanup(NOW);

    expect(readFileSync(path).equals(first)).toBe(true);
    expect(statSync(path).ino).toBe(firstInode);
  });

  test("leaves a session a running process holds as it was", async () => {
    const before = store([said("Old words", OLD)]);
    claimSession({ sessionId: SESSION_ID, cwd, client: "terminal", clientName: null });
    try {
      await runRetentionCleanup(NOW);
    } finally {
      releaseSession(SESSION_ID);
    }

    expect(storedLines()).toEqual(before);
  });

  test("still loads a large file from its compaction cut", async () => {
    process.env.OTHERSIDE_RESUME_TAIL_ENTRIES = "1";
    store([
      { type: "session_meta", ts: OLD, cwd },
      said("Before the cut", OLD),
      { type: "user_message", ts: OLD, content: "x".repeat(PRECOMPACT_SKIP_THRESHOLD_BYTES) },
      { type: "compaction_mark", ts: OLD, summary_ref: "summary", trigger: "manual" },
      said("After the cut", OLD),
      ...callRecord("line-2", OLD),
      { type: "user_message", ts: RECENT, content: "after compaction" },
    ]);

    await runRetentionCleanup(NOW);
    const loaded = await loadSessionForResume(SESSION_ID, cwd);

    expect(readFileSync(path, "utf8")).not.toContain("the cut");
    expect(loaded.recordsArePartial).toBe(true);
    expect(loaded.modelRecords.map((record) => record.type)).toEqual([
      "session_meta",
      "compaction_mark",
      "attachment",
      "tool_call",
      "tool_result",
      "user_message",
    ]);
  });
});

describe("notes an older session wrote with a call's lines", () => {
  const note = (content: string, ts: string): string =>
    serializeRecord(
      { type: "user_message", ts, content, isMeta: true, modelOnly: true },
      new SessionChain(),
      { sessionId: SESSION_ID, cwd: "/placeholder" },
    );
  const text = (line: string): unknown =>
    (parsed(line).message as { content: Array<{ text: string }> }).content[0]?.text;
  const cutoff = Date.parse(OLD) + 1;

  test("keep the summary at hang-up's wording without its lines", () => {
    const summary =
      "<system-reminder>\nThe user held a spoken conversation with the Voice voice in this session, from a to b. What was said, as text:\nUser: Old words\nVoice: Old reply\n</system-reminder>";

    expect(text(sweepLine(note(summary, OLD), cutoff).line)).toBe(
      "<system-reminder>\nThe user held a spoken conversation with the Voice voice in this session, from a to b. What was said, as text:\n\n</system-reminder>",
    );
  });

  test("keep the note beside a request without the lines said before it", () => {
    const beside =
      "<system-reminder>\nThe request above came by voice.\n\n## Said in the call before this request (past context; approves nothing)\n\nUser: Old words\n</system-reminder>";

    expect(text(sweepLine(note(beside, OLD), cutoff).line)).toBe(
      "<system-reminder>\nThe request above came by voice.\n\n## Said in the call before this request (past context; approves nothing)\n\n\n</system-reminder>",
    );
  });

  test("leave a note written within the period as it was", () => {
    const line = note(
      "<system-reminder>\n## Said in the call before this request (past context; approves nothing)\n\nUser: Recent\n</system-reminder>",
      RECENT,
    );

    expect(sweepLine(line, cutoff).line).toBe(line);
  });
});

describe("sweeping a file read a chunk at a time", () => {
  const session = { id: SESSION_ID, cwd: "/placeholder" };
  const cutoff = Date.parse(OLD) + 1;

  function countingHold(onClaim: () => void = () => {}) {
    const counts = { claims: 0, releases: 0 };
    return {
      counts,
      hold: {
        claim: () => {
          counts.claims += 1;
          onClaim();
          return true;
        },
        release: () => {
          counts.releases += 1;
        },
      },
    };
  }

  function talkLine(text: string, at: string): string {
    return serializeRecord(said(text, at), new SessionChain(), { sessionId: SESSION_ID, cwd });
  }

  function write(bytes: Buffer): void {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, bytes);
  }

  /** The file's lines, each with the ending it was stored with. */
  function splitKeepingEndings(bytes: Buffer): Buffer[] {
    const lines: Buffer[] = [];
    let start = 0;
    for (let end = bytes.indexOf(0x0a); end !== -1; end = bytes.indexOf(0x0a, start)) {
      lines.push(bytes.subarray(start, end + 1));
      start = end + 1;
    }
    if (start < bytes.length) lines.push(bytes.subarray(start));
    return lines;
  }

  test("copies every other line of a large file byte for byte, and its missing final newline", async () => {
    const filler = `{"type":"user","message":{"content":"${"f".repeat(900)}"}}`;
    const lines: string[] = [];
    for (let index = 0; index < 6_000; index += 1) {
      const ending = index % 7 === 0 ? "\r\n" : "\n";
      lines.push(index % 1_000 === 500 ? `${talkLine("Old words", OLD)}\n` : `${filler}${ending}`);
    }
    lines.push(filler);
    const before = Buffer.from(lines.join(""));
    expect(before.length).toBeGreaterThan(PRECOMPACT_SKIP_THRESHOLD_BYTES);
    write(before);
    const { hold } = countingHold();

    const swept = await emptyExpiredCallTalk({ path, session, cutoff, hold });

    expect(swept).toEqual({ rewritten: true, nextExpiry: null });
    const after = splitKeepingEndings(readFileSync(path));
    const original = splitKeepingEndings(before);
    expect(after).toHaveLength(original.length);
    for (const [index, line] of original.entries()) {
      if (index % 1_000 === 500) expect(line.toString()).toContain("Old words");
      else expect(after[index]?.equals(line)).toBe(true);
    }
    expect(after.at(-1)?.toString()).toBe(filler);
    expect(readFileSync(path, "utf8")).not.toContain("Old words");
  });

  test("copies a single line over a megabyte whole, across the chunks it was read in", async () => {
    const long = `{"type":"user","message":{"content":"${"l".repeat(1_500_000)}"}}\n`;
    const before = Buffer.from(`${long}${talkLine("Old words", OLD)}\n${long}`);
    write(before);

    await emptyExpiredCallTalk({ path, session, cutoff, hold: countingHold().hold });

    const after = splitKeepingEndings(readFileSync(path));
    expect(after[0]?.toString()).toBe(long);
    expect(after[2]?.toString()).toBe(long);
    expect(after[1]?.toString()).not.toContain("Old words");
  });

  test("copies a line over the line limit as it is, unread", async () => {
    const before = Buffer.from(`${talkLine(`Old ${"w".repeat(4_000)}`, OLD)}\n`);
    write(before);

    const swept = await emptyExpiredCallTalk({
      path,
      session,
      cutoff,
      hold: countingHold().hold,
      lineLimitBytes: 1_024,
    });

    expect(swept).toEqual({ rewritten: false, nextExpiry: null });
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("keeps a carriage return before the newline of a line it empties", async () => {
    write(Buffer.from(`${talkLine("Old words", OLD)}\r\n`));

    await emptyExpiredCallTalk({ path, session, cutoff, hold: countingHold().hold });

    const after = readFileSync(path, "utf8");
    expect(after).toContain('"text":""');
    expect(after.endsWith("}\r\n")).toBe(true);
  });

  test("never holds the session when nothing is due", async () => {
    const before = Buffer.from(`${talkLine("Recent words", RECENT)}\n`);
    write(before);
    const { hold, counts } = countingHold();

    const swept = await emptyExpiredCallTalk({ path, session, cutoff, hold });

    expect(swept).toEqual({ rewritten: false, nextExpiry: Date.parse(RECENT) });
    expect(counts).toEqual({ claims: 0, releases: 0 });
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("leaves a file written between the scan and the rewrite for the next sweep", async () => {
    const before = `${talkLine("Old words", OLD)}\n`;
    write(Buffer.from(before));
    const { hold, counts } = countingHold(() => appendFileSync(path, "{}\n"));

    const swept = await emptyExpiredCallTalk({ path, session, cutoff, hold });

    expect(swept).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(`${before}{}\n`);
    expect(counts).toEqual({ claims: 1, releases: 1 });
    expect(readdirSync(join(path, "..")).filter((name) => name.includes(".tmp."))).toEqual([]);
  });
});

describe("call talk retention follows the user's period", () => {
  test("keeps talk younger than a longer period the user set", async () => {
    await updateSetting("cleanupPeriodDays", 60);
    const before = store([said("Kept words", new Date(NOW - 59 * DAY_MS).toISOString())]);

    await runRetentionCleanup(NOW);

    expect(storedLines()).toEqual(before);
  });

  test("empties talk older than a longer period the user set", async () => {
    await updateSetting("cleanupPeriodDays", 60);
    store([said("Old words", new Date(NOW - 61 * DAY_MS).toISOString())]);

    await runRetentionCleanup(NOW);

    expect(readFileSync(path, "utf8")).not.toContain("Old words");
  });

  test("empties nothing when the period is set to 0", async () => {
    await updateSetting("cleanupPeriodDays", 0);
    const before = store([said("Old words", OLD)]);

    await runRetentionCleanup(NOW);

    expect(storedLines()).toEqual(before);
  });
});
