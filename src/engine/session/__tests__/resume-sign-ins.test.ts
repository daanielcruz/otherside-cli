import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  chooseSessionSignIn,
  closeSessionSignIns,
  openSessionSignInId,
  openSessionSignIns,
  sessionSignInIds,
} from "@/engine/accounts/session-sign-in.ts";
import { Agent } from "@/engine/queue/index.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { loadSessionForResume } from "@/engine/session/persist.ts";
import type { SessionMetaRecord, SessionRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { Session, SessionChain } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { claimSession, liveSessionEntry, releaseSession } from "@/engine/session/registry.ts";
import { saveSessionSignIns } from "@/engine/session/released-sign-ins.ts";
import { createResumeSession, type ResumeSessionFn } from "@/engine/session/resume.ts";
import { PRECOMPACT_SKIP_THRESHOLD_BYTES } from "@/engine/session/resume-chain.ts";
import { detachSessionWorktreeHost } from "@/engine/session/worktree.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";

const cwd = process.cwd();
const ts = "2026-01-01T00:00:00.000Z";
const message = { type: "user_message", ts, content: "hello" } as const;
const route = { provider: "anthropic", model: "claude-opus-5-5" } as const;
const noop = (): void => {};
const broker: BrokerHandle = {
  read: () => ({
    ...route,
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: noop,
};
let root: string;
let previousEnv: Record<string, string | undefined>;
let previousCwd: string;
let session: Session;
let agent: Agent;
let resume: ResumeSessionFn;
let displayed: readonly TranscriptEntry[];
let source: string;
let target: string;
let other: string;

/** Resume takes its paste store factory as a dependency; nothing here pastes. */
function createPasteStore(): PasteStore {
  return {
    add: () => ({ id: 1, placeholder: "" }),
    get: () => undefined,
    list: () => [],
    clear: noop,
  };
}

function meta(id?: string): SessionMetaRecord {
  return { type: "session_meta", ts, cwd, ...route, ...(id ? { signIns: { anthropic: id } } : {}) };
}

function writeSession(id: string, records: SessionRecord[]): void {
  const path = sessionPathForCwd(cwd, id);
  mkdirSync(dirname(path), { recursive: true });
  const chain = new SessionChain();
  writeFileSync(
    path,
    records.map((r) => serializeRecord(r, chain, { sessionId: id, cwd })).join("\n") + "\n",
  );
}

function open(id: string, signIns: Session["signIns"]): void {
  expect(claimSession({ sessionId: id, cwd, client: "terminal", clientName: null }).claimed).toBe(
    true,
  );
  openSessionSignIns(id, signIns);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "resume-sign-ins-"));
  previousCwd = getTrackedCwd();
  const env = {
    OTHERSIDE_CONFIG_DIR: root,
    OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(root, "sessions"),
    OTHERSIDE_RESUME_TAIL_ENTRIES: "1",
    OTHERSIDE_DISABLE_PRECOMPACT_SKIP: "0",
  };
  previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const entry = {
    kind: "api_key",
    addedAt: ts,
    credential: { apiKey: "fixture" },
    install: { deviceId: "d".repeat(64) },
  };
  writeFileSync(
    join(root, "credentials.json"),
    JSON.stringify({ extraSignIns: { anthropic: { next: 3, entries: { x1: entry, x2: entry } } } }),
  );
  source = uuidv4();
  target = uuidv4();
  other = uuidv4();
  session = new Session(source);
  session.signIns = { anthropic: "x1" };
  open(source, session.signIns);
  open(other, { anthropic: "x2" });
  agent = new Agent({ session, broker, config: DEFAULT_CONFIG });
  displayed = [{ kind: "user", id: source, text: "previous conversation" }];
  let pending = displayed;
  resume = createResumeSession({
    session,
    broker,
    agent,
    sessionTitle: { setTitle: noop, setAttempted: noop, reset: noop },
    createPasteStore,
    recordsToTranscript: (records) =>
      records
        .filter((record) => record.type === "user_message")
        .map((record) => ({ kind: "user", id: record.uuid ?? uuidv4(), text: record.content })),
    getRuntimeConfig: () => DEFAULT_CONFIG,
    setTranscript: (value) => {
      pending = typeof value === "function" ? value(pending) : value;
    },
    setMainLastContext: noop,
    setUsageByProvider: noop,
    setMainTokenTotals: noop,
    pasteStoreRef: { current: createPasteStore() },
    suppressBrokerPersistenceRef: { current: false },
    persistedSessionBrokerStateRef: { current: "" },
    nextTranscriptId: uuidv4,
    transcriptBatch: {
      flushNow: () => {
        displayed = pending;
      },
    },
    runSessionFinalizers: noop,
    resetRenderSurface: noop,
  });
});

afterEach(() => {
  agent.dispose();
  detachSessionWorktreeHost(session.id);
  setActivePasteStore(null);
  setTrackedCwd(previousCwd);
  for (const id of [source, target, other]) {
    closeSessionSignIns(id);
    releaseSession(id);
  }
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeScratch(root);
});

function expectBinding(id: string, extra?: string): void {
  const expected = extra ? { anthropic: extra } : {};
  expect(session.id).toBe(id);
  expect(session.signIns).toEqual(expected);
  expect(openSessionSignInId(id, "anthropic")).toBe(extra ?? null);
  expect(sessionSignInIds({ sessionId: `${id}/agent/image` })).toEqual(expected);
  expect(liveSessionEntry(id)?.sessionId).toBe(id);
  expect(liveSessionEntry(id)?.signIns).toEqual(extra ? expected : undefined);
  expect(openSessionSignInId(other, "anthropic")).toBe("x2");
  expect(liveSessionEntry(other)?.signIns).toEqual({ anthropic: "x2" });
}

test("interactive resume binds the last pre-compaction selection before rebind and accepts standard on the same model", async () => {
  chooseSessionSignIn(session, "anthropic", null);
  session.clientContext = "current";
  writeSession(target, [
    meta("x1"),
    { ...meta("x2"), clientContext: "recorded" },
    { ...message, content: "x".repeat(PRECOMPACT_SKIP_THRESHOLD_BYTES) },
    { type: "compaction_mark", ts, summary_ref: "summary", trigger: "manual" },
    message,
  ]);
  const rebind = agent.rebindSessionIdentity.bind(agent);
  const observed = spyOn(agent, "rebindSessionIdentity").mockImplementation(() => {
    expectBinding(target, "x2");
    rebind();
  });
  try {
    const loaded = await loadSessionForResume(target);
    expect(loaded.tailRecords.map((r) => r.type)).toEqual(["user_message"]);
    await resume(target);
    expect(observed).toHaveBeenCalledTimes(1);
  } finally {
    observed.mockRestore();
  }
  expect(session.clientContext).toBe("current");
  expect(chooseSessionSignIn(session, "anthropic", null)).toBe(true);
  await saveSessionSignIns(session, broker);
  expectBinding(target);
  const loaded = await loadSessionForResume(target);
  expect(loaded.records.findLast((r) => r.type === "session_meta")?.signIns).toBeUndefined();
});

test("interactive resume replaces one extra with another and evicts the recorded selection", async () => {
  writeSession(target, [meta("x1"), message]);
  const ref = { sessionId: target, cwd };
  expect(sessionSignInIds(ref)).toEqual({ anthropic: "x1" });
  writeSession(target, [meta("x2"), message]);
  await resume(target);
  expectBinding(target, "x2");
  expect(openSessionSignInId(source, "anthropic")).toBeNull();
  expect(liveSessionEntry(source)).toBeNull();
  closeSessionSignIns(target);
  expect(sessionSignInIds(ref)).toEqual({ anthropic: "x2" });
});

for (const records of [[message], [meta("x2"), meta(), message]]) {
  test(`interactive resume returns to standard with ${records.length === 1 ? "no metadata" : "a final empty selection"}`, async () => {
    writeSession(target, records);
    await resume(target);
    writeSession(target, [meta("x2"), message]);
    expectBinding(target);
    expect(sessionSignInIds({ sessionId: `${target}/agent`, cwd })).toEqual({});
    expect(openSessionSignInId(source, "anthropic")).toBeNull();
  });
}

test("resuming the same identity refreshes its selection and keeps its claim", async () => {
  writeSession(source, [meta("x2"), message]);
  await resume(source);
  expectBinding(source, "x2");
  writeSession(source, [meta(), message]);
  await resume(source);
  expectBinding(source);
});

test("interactive resume releases a removed entry and records only the remaining selection", async () => {
  writeSession(target, [meta("x9"), message]);
  await resume(target);
  expectBinding(target);
  const loaded = await loadSessionForResume(target);
  expect(loaded.records.findLast((r) => r.type === "session_meta")?.signIns).toBeUndefined();
});

test("interactive resume flushes the new conversation and drops prior permissions even if saving fails", async () => {
  agent.sessionAllowedToolPatterns.add("fixture-only");
  writeSession(target, [meta("x9"), message]);
  const rebind = agent.rebindSessionIdentity.bind(agent);
  const observed = spyOn(agent, "rebindSessionIdentity").mockImplementation(() => {
    expect(agent.sessionAllowedToolPatterns.size).toBe(0);
    rebind();
    const path = sessionPathForCwd(cwd, target);
    rmSync(path);
    mkdirSync(path);
  });
  try {
    await expect(resume(target)).rejects.toThrow(
      "Session resumed, but its sign-ins could not be saved:",
    );
    expectBinding(target);
    expect(liveSessionEntry(source)).toBeNull();
    expect(displayed).toMatchObject([{ kind: "user", text: message.content }]);
    expect(agent.sessionAllowedToolPatterns.size).toBe(0);
  } finally {
    observed.mockRestore();
  }
});

test("interactive resume cannot displace a session held by another process", async () => {
  writeSession(target, [meta("x2"), message]);
  const holder = Bun.spawn(
    [process.execPath, join(import.meta.dir, "session-holder-fixture.ts"), target],
    {
      env: process.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  try {
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe("claimed");
    await expect(resume(target)).rejects.toThrow("is open in holder");
    expectBinding(source, "x1");
    expect(liveSessionEntry(target)?.pid).toBe(holder.pid);
    expect(openSessionSignInId(target, "anthropic")).toBeNull();
  } finally {
    holder.stdin.end();
    await holder.exited;
  }
});

test("missing and empty destinations leave the current selection and claim alone", async () => {
  await expect(resume(target)).rejects.toThrow();
  expectBinding(source, "x1");
  expect(liveSessionEntry(target)).toBeNull();
  writeSession(target, []);
  await resume(target);
  expectBinding(source, "x1");
  expect(liveSessionEntry(target)).toBeNull();
});
