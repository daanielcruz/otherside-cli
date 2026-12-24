import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildResumedSession } from "@/boot/startup-session.ts";
import { closeSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { takePreTurnMetaEntries } from "@/engine/queue/meta-messages.ts";
import { loadSessionForResume } from "@/engine/session/index.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { releaseSession } from "@/engine/session/registry.ts";
import { voiceChatStartedRecord } from "@/engine/voice/voice-chat.ts";
import { voiceChatLineRecord } from "@/engine/voice/voice-chat-lines.ts";
import { voiceRecordFollowsReminder } from "@/harness/routines/voice-conversation/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { createSessionBroker } from "@/modes/acp/session/broker.ts";

const ts = "2030-01-01T19:00:00.000Z";
let cwd: string;
let sessionId: string;
let path: string;
let previousCwd: string;
let previousEnv: Record<string, string | undefined>;
let broker: ReturnType<typeof createSessionBroker>;
let opened: Awaited<ReturnType<typeof buildResumedSession>> | undefined;

beforeEach(() => {
  previousCwd = getTrackedCwd();
  cwd = mkdtempSync(join(tmpdir(), "startup-unfinished-call-"));
  const env = {
    HOME: cwd,
    OTHERSIDE_CONFIG_DIR: join(cwd, "config"),
    OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(cwd, "sessions"),
    OTHERSIDE_SCRATCHPAD_DIR: join(cwd, "scratchpad"),
  };
  previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  sessionId = uuidv4();
  path = sessionPathForCwd(cwd, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  registerAllProviders();
  broker = createSessionBroker(DEFAULT_CONFIG, []);
});

afterEach(() => {
  opened?.agent.dispose();
  opened = undefined;
  broker.release();
  closeSessionSignIns(sessionId);
  releaseSession(sessionId);
  setTrackedCwd(previousCwd);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeScratch(cwd);
});

function lines(records: SessionRecord[]): string {
  const chain = new SessionChain();
  const serialized = records.map((record) => serializeRecord(record, chain, { sessionId, cwd }));
  return `${serialized.join("\n")}\n`;
}

test("resuming a session closes the call its last process cut short and gives its next turn the talk its model never read", async () => {
  writeFileSync(
    path,
    lines([
      { type: "session_meta", ts, cwd },
      { type: "user_message", ts, content: "Typed before the call." },
      { type: "assistant_message", ts, content: "Answered before the call." },
      voiceChatStartedRecord("call-cut-short", "Placeholder", Date.parse(ts)),
      voiceChatLineRecord("call-cut-short", "Placeholder", {
        speaker: "user",
        text: "Keep the placeholder port in mind.",
        at: "2030-01-01T19:00:05.000Z",
      }),
    ]),
  );
  const loaded = await loadSessionForResume(sessionId, cwd);
  opened = await buildResumedSession({
    effectiveResumeId: sessionId,
    resumeRecords: loaded.records,
    resumeRecordsArePartial: loaded.recordsArePartial,
    resumeModelRecords: loaded.modelRecords,
    resumeUsageRecords: loaded.usageRecords,
    chainHead: loaded.chainHead,
    resumeCwd: loaded.cwd,
    isResume: true,
    isPrint: true,
    broker,
    cfg: DEFAULT_CONFIG,
  });

  expect(opened.session.messages.at(-1)).toMatchObject({
    role: "assistant",
  });
  const waiting = takePreTurnMetaEntries(sessionId).map((pending) => pending.entry);
  expect(waiting).toEqual([
    { kind: "text", text: voiceRecordFollowsReminder() },
    expect.objectContaining({
      kind: "tool_pair",
      toolName: "VoiceCallRecord",
      result: expect.stringContaining(
        "<voice-call-talk>\nUser (voice): Keep the placeholder port in mind.\n</voice-call-talk>",
      ),
    }),
  ]);
  const reloaded = await loadSessionForResume(sessionId, cwd);
  const closing = reloaded.records.flatMap((record) =>
    record.type === "attachment" && record.attachment.type === "voice_chat"
      ? [record.attachment]
      : [],
  );
  expect(closing).toEqual([
    expect.objectContaining({ conversationId: "call-cut-short", cause: "lost", durationMs: 5_000 }),
  ]);
});
