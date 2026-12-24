import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildResumedSession } from "@/boot/startup-session.ts";
import {
  chooseSessionSignIn,
  closeSessionSignIns,
  resolveSessionSignIn,
  sessionSignInId,
  sessionSignInIds,
} from "@/engine/accounts/session-sign-in.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { loadSessionForResume } from "@/engine/session/index.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { SessionMetaRecord, SessionRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { claimSession, liveSessionEntry, releaseSession } from "@/engine/session/registry.ts";
import { PRECOMPACT_SKIP_THRESHOLD_BYTES } from "@/engine/session/resume-chain.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { createSessionBroker } from "@/modes/acp/session/broker.ts";

const ts = "2026-01-01T00:00:00.000Z";
let cwd: string;
let sessionId: string;
let path: string;
let previousCwd: string;
let previousEnv: Record<string, string | undefined>;
let broker: ReturnType<typeof createSessionBroker>;
let opened: Awaited<ReturnType<typeof buildResumedSession>> | undefined;

beforeEach(() => {
  previousCwd = getTrackedCwd();
  cwd = mkdtempSync(join(tmpdir(), "startup-sign-ins-"));
  const env = {
    HOME: cwd,
    OTHERSIDE_CONFIG_DIR: join(cwd, "config"),
    OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(cwd, "sessions"),
    OTHERSIDE_SCRATCHPAD_DIR: join(cwd, "scratchpad"),
    OTHERSIDE_RESUME_TAIL_ENTRIES: "1",
    OTHERSIDE_DISABLE_PRECOMPACT_SKIP: "0",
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

function meta(extra?: string): SessionMetaRecord {
  return { type: "session_meta", ts, cwd, ...(extra ? { signIns: { anthropic: extra } } : {}) };
}

function lines(records: SessionRecord[]): string {
  const chain = new SessionChain();
  const serialized = records.map((record) => serializeRecord(record, chain, { sessionId, cwd }));
  return `${serialized.join("\n")}\n`;
}

async function resumeCompactedSession(
  lastMeta: SessionMetaRecord,
  signIns?: Record<string, string>,
) {
  writeFileSync(
    path,
    lines([
      meta("x1"),
      lastMeta,
      { type: "user_message", ts, content: "x".repeat(PRECOMPACT_SKIP_THRESHOLD_BYTES) },
      { type: "compaction_mark", ts, summary_ref: "summary", trigger: "manual" },
      { type: "user_message", ts, content: "after compaction" },
    ]),
  );
  const loaded = await loadSessionForResume(sessionId, cwd);
  expect(loaded.recordsArePartial).toBe(true);
  expect(loaded.tailRecords.map((record) => record.type)).toEqual(["user_message"]);
  expect(loaded.modelRecords.some((record) => record.type === "compaction_mark")).toBe(true);
  expect(loaded.records.findLast((record) => record.type === "session_meta")).toEqual(lastMeta);
  opened = await buildResumedSession({
    ...(signIns ? { signIns } : {}),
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
  return opened.session;
}

test("an open standard session ignores later sign-ins on disk until closed", async () => {
  const session = await resumeCompactedSession(meta());
  expect(session.signIns).toEqual({});
  appendFileSync(path, lines([meta("x2")]));

  const ref = { sessionId, cwd };
  expect(sessionSignInId(ref, "anthropic")).toBeNull();
  expect(sessionSignInIds({ sessionId: `${sessionId}/agent-1`, cwd })).toEqual({});
  expect(resolveSessionSignIn(ref, "anthropic")).toEqual({ kind: "standard" });
  expect(liveSessionEntry(sessionId)).toBeNull();

  closeSessionSignIns(sessionId);
  expect(sessionSignInIds(ref)).toEqual({ anthropic: "x2" });
});

test("a fork's standard override also applies to side requests", async () => {
  await resumeCompactedSession(meta("x2"), {});
  expect(sessionSignInIds({ sessionId: `${sessionId}/agent-1`, cwd })).toEqual({});
});

test("a claimed session keeps its extra until an explicit switch", async () => {
  expect(claimSession({ sessionId, cwd, client: "acp", clientName: null }).claimed).toBe(true);
  const session = await resumeCompactedSession(meta("x2"));
  appendFileSync(path, lines([meta("x3")]));

  const child = { sessionId: `${sessionId}/agent-1/image`, cwd };
  expect(session.signIns).toEqual({ anthropic: "x2" });
  expect(sessionSignInIds(child)).toEqual(session.signIns);
  expect(liveSessionEntry(sessionId)?.signIns).toEqual(session.signIns);
  expect(sessionSignInId(child, "anthropic")).toBe("x2");
  expect(sessionSignInId(child, "codex")).toBeNull();

  expect(chooseSessionSignIn(session, "anthropic", null)).toBe(true);
  expect(sessionSignInIds(child)).toEqual({});
  expect(sessionSignInId(child, "anthropic")).toBeNull();
  expect(liveSessionEntry(sessionId)?.signIns).toBeUndefined();
});
