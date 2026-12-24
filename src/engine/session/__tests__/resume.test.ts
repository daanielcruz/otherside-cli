import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import * as childProcessModule from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const originalChildProcess = { ...childProcessModule };
mock.module("node:child_process", () => ({
  ...originalChildProcess,
  execFile: (
    _file: string,
    _args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => callback(null, "", ""),
}));

import { Agent } from "@/engine/queue/index.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { appendRecord, loadSessionForResume } from "@/engine/session/persist.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { loadSystemInjectionsForSession } from "@/engine/session/system-injection-store.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import {
  createResumeSession,
  hydrateSessionFromRecords,
  type ResumeSessionDeps,
  replaySystemInjectionsFromRecords,
} from "../resume.ts";

afterAll(() => {
  mock.module("node:child_process", () => originalChildProcess);
});

// Resuming installs the session's paste store in the process-wide registry, so the
// stand-ins used here must not outlive their test — tools that reach for the store
// would find a stub that answers to none of its methods.
afterEach(() => {
  setActivePasteStore(null);
});

describe("hydrateSessionFromRecords", () => {
  it("hydrates model context independently from full render records", () => {
    const session = new Session("test-session");
    const pasteStoreRef = { current: {} as PasteStore };
    const records: SessionRecord[] = [
      {
        type: "user_message",
        ts: "2026-06-23T00:00:00.000Z",
        content: "visible pre-compact history",
      },
      {
        type: "user_message",
        ts: "2026-06-23T00:00:01.000Z",
        content: "active model context",
      },
    ];

    hydrateSessionFromRecords({
      session,
      id: "test-session",
      records,
      modelRecords: [records[1]!],
      usageRecords: [],
      chainHead: null,
      pasteStoreRef,
      createPasteStore: () => ({}) as PasteStore,
    });

    expect(session.records).toEqual(records);
    expect(JSON.stringify(session.messages)).not.toContain("visible pre-compact history");
    expect(JSON.stringify(session.messages)).toContain("active model context");
  });

  it("restores the tool output archive from records", () => {
    const session = new Session("test-session");
    const pasteStoreRef = { current: {} as PasteStore };
    const mockCreatePasteStore = () => ({}) as PasteStore;

    const records: SessionRecord[] = [
      {
        type: "tool_call",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        tool_name: "Read",
        args: { path: "foo.txt" },
      },
      {
        type: "tool_result",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        result: "original raw tool result content",
        is_error: false,
      },
      {
        type: "content_replacement",
        ts: "2026-06-23T00:00:00.000Z",
        kind: "tool-result",
        toolUseId: "call-1",
        replacement: "replaced content sentinel",
      },
    ];

    hydrateSessionFromRecords({
      session,
      id: "test-session",
      records,
      usageRecords: [],
      chainHead: null,
      pasteStoreRef,
      createPasteStore: mockCreatePasteStore,
    });

    expect(session.id).toBe("test-session");
    expect(session.toolOutputArchive).toBeDefined();
    expect(session.toolOutputArchive?.notices.get("call-1")).toBe("replaced content sentinel");
  });
});

describe("resume cwd guard", () => {
  let base: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "otherside-resume-cwd-test-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(base);
  });

  it("matches canonical paths when the current cwd is a symlink", async () => {
    const persistedCwd = join(base, "repo");
    const linkedCwd = join(base, "repo-link");
    mkdirSync(persistedCwd);
    symlinkSync(persistedCwd, linkedCwd, "dir");
    const persisted = new Session("canonical-resume", persistedCwd);
    await appendRecord(persisted, {
      type: "user_message",
      ts: "2026-06-23T00:00:00.000Z",
      content: "hello",
    });

    const loaded = await loadSessionForResume(persisted.id, linkedCwd);
    expect(loaded.records).toHaveLength(1);
  });

  it("keeps title generation closed when a resumed session has no title", async () => {
    const persisted = new Session("untitled-resume", process.cwd());
    await appendRecord(persisted, {
      type: "user_message",
      ts: "2026-06-23T00:00:00.000Z",
      content: "hello",
    });

    const noop = (): void => {};
    const attempts: boolean[] = [];
    const titles: (string | null)[] = [];
    const current = new Session("current-session", process.cwd());
    const resume = createResumeSession({
      session: current,
      broker: {
        read: () => ({
          provider: "anthropic",
          model: "test-model",
          effort: "high",
          fastMode: false,
          permissionMode: "default",
          ultracode: false,
        }),
        dispatch: noop,
      },
      agent: {
        resetSessionScopedPermissions: noop,
        rebindSessionIdentity: noop,
        discardInjections: noop,
      },
      sessionTitle: {
        setTitle: (title: string | null) => {
          titles.push(title);
        },
        setAttempted: (attempted: boolean) => {
          attempts.push(attempted);
        },
        reset: noop,
      },
      createPasteStore: () => ({ clear: noop }),
      recordsToTranscript: () => [],
      getRuntimeConfig: () => ({}),
      setTranscript: noop,
      setMainLastContext: noop,
      setUsageByProvider: noop,
      setMainTokenTotals: noop,
      pasteStoreRef: { current: { clear: noop } },
      suppressBrokerPersistenceRef: { current: false },
      persistedSessionBrokerStateRef: { current: "" },
      nextTranscriptId: (prefix: string) => `${prefix}_test`,
      transcriptBatch: { flushNow: noop },
      runSessionFinalizers: noop,
      resetRenderSurface: noop,
    } as unknown as ResumeSessionDeps);

    await resume(persisted.id);
    // A resumed session is past its first message, so the missing title must
    // not reopen generation — attempted stays latched after the async load.
    for (let tick = 0; tick < 20; tick++) await new Promise((r) => setTimeout(r, 5));

    expect(attempts).toEqual([true]);
    expect(titles).toEqual([null]);
  });

  it("resets the transcript view before replacing the current session", async () => {
    const persisted = new Session("view-reset-resume", process.cwd());
    await appendRecord(persisted, {
      type: "user_message",
      ts: "2026-06-23T00:00:00.000Z",
      content: "resumed message",
    });

    const noop = (): void => {};
    const order: string[] = [];
    const current = new Session("current-session", process.cwd());
    let currentEntries: readonly TranscriptEntry[] = [
      { id: "current-entry", kind: "user", text: "current message" },
    ];
    const resume = createResumeSession({
      session: current,
      broker: {
        read: () => ({
          provider: "anthropic",
          model: "test-model",
          effort: "high",
          fastMode: false,
          permissionMode: "default",
          ultracode: false,
        }),
        dispatch: noop,
      },
      agent: {
        resetSessionScopedPermissions: noop,
        rebindSessionIdentity: noop,
        discardInjections: noop,
      },
      sessionTitle: { setTitle: noop, setAttempted: noop, reset: noop },
      createPasteStore: () => ({ clear: noop }),
      recordsToTranscript: () => [{ id: "resumed-entry", kind: "user", text: "resumed message" }],
      getRuntimeConfig: () => ({}),
      setTranscript: (value: Parameters<ResumeSessionDeps["setTranscript"]>[0]) => {
        order.push("replace");
        currentEntries = typeof value === "function" ? value(currentEntries) : value;
      },
      setMainLastContext: noop,
      setUsageByProvider: noop,
      setMainTokenTotals: noop,
      pasteStoreRef: { current: { clear: noop } },
      suppressBrokerPersistenceRef: { current: false },
      persistedSessionBrokerStateRef: { current: "" },
      nextTranscriptId: (prefix: string) => `${prefix}_test`,
      transcriptBatch: { flushNow: () => order.push("flush") },
      runSessionFinalizers: noop,
      resetRenderSurface: () => order.push("reset"),
    } as unknown as ResumeSessionDeps);

    await resume(persisted.id);

    expect(order.slice(-3)).toEqual(["reset", "replace", "flush"]);
    expect(currentEntries).toEqual([
      { id: "resumed-entry", kind: "user", text: "resumed message" },
    ]);
  });

  it("leaves input the session still had queued unsent and replays only the system's injections", async () => {
    const persisted = new Session("closed-with-queued-input", process.cwd());
    await appendRecord(persisted, {
      type: "user_message",
      ts: "2026-07-20T00:00:00.000Z",
      content: "fixture prompt the session answered",
    });
    await appendRecord(persisted, {
      type: "injection_queued",
      ts: "2026-07-20T00:00:01.000Z",
      text: "fixture input still queued when the session closed",
      source: "user",
      queueId: "queued-at-close",
    });
    await appendRecord(persisted, {
      type: "injection_queued",
      ts: "2026-07-20T00:00:02.000Z",
      text: "fixture system reminder",
      source: "system",
    });

    const noop = (): void => {};
    const current = new Session("current-session", process.cwd());
    const broker = {
      read: () => ({
        provider: "anthropic",
        model: "test-model",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        ultracode: false,
      }),
      dispatch: noop,
    } as unknown as ResumeSessionDeps["broker"];
    const agent = new Agent({ session: current, config: DEFAULT_CONFIG, broker });
    const resume = createResumeSession({
      session: current,
      broker,
      agent,
      sessionTitle: { setTitle: noop, setAttempted: noop, reset: noop },
      createPasteStore: () => ({ clear: noop }),
      recordsToTranscript: () => [],
      getRuntimeConfig: () => ({}),
      setTranscript: noop,
      setMainLastContext: noop,
      setUsageByProvider: noop,
      setMainTokenTotals: noop,
      pasteStoreRef: { current: { clear: noop } },
      suppressBrokerPersistenceRef: { current: false },
      persistedSessionBrokerStateRef: { current: "" },
      nextTranscriptId: (prefix: string) => `${prefix}_test`,
      transcriptBatch: { flushNow: noop },
      runSessionFinalizers: noop,
      resetRenderSurface: noop,
    } as unknown as ResumeSessionDeps);

    await resume(persisted.id);

    expect(agent.injections.peek()).toEqual(["fixture system reminder"]);
    expect(agent.pendingUserInputDrainer).toBeNull();
  });

  it("refuses the panel callback before mutating session state", async () => {
    const persistedCwd = join(base, "other-repo");
    const persisted = new Session("cross-directory-resume", persistedCwd);
    await appendRecord(persisted, {
      type: "user_message",
      ts: "2026-06-23T00:00:00.000Z",
      content: "hello",
    });

    let mutations = 0;
    const unexpectedMutation = (): never => {
      mutations += 1;
      throw new Error("resume mutated state before cwd validation");
    };
    const current = new Session("current-session", process.cwd());
    const resume = createResumeSession({
      session: current,
      broker: { read: unexpectedMutation, dispatch: unexpectedMutation },
      agent: { resetSessionScopedPermissions: unexpectedMutation },
      sessionTitle: {
        setTitle: unexpectedMutation,
        setAttempted: unexpectedMutation,
        reset: unexpectedMutation,
      },
      createPasteStore: unexpectedMutation,
      recordsToTranscript: unexpectedMutation,
      getRuntimeConfig: unexpectedMutation,
      setTranscript: unexpectedMutation,
      setMainLastContext: unexpectedMutation,
      setUsageByProvider: unexpectedMutation,
      setMainTokenTotals: unexpectedMutation,
      pasteStoreRef: { current: {} },
      suppressBrokerPersistenceRef: { current: false },
      persistedSessionBrokerStateRef: { current: "" },
      nextTranscriptId: unexpectedMutation,
      transcriptBatch: { flushNow: unexpectedMutation },
      runSessionFinalizers: unexpectedMutation,
      resetRenderSurface: unexpectedMutation,
    } as unknown as ResumeSessionDeps);

    await expect(resume(persisted.id)).rejects.toThrow(
      `This session belongs to a different directory. Open ${persistedCwd} to resume it.`,
    );
    expect(mutations).toBe(0);
    expect(current.id).toBe("current-session");
    expect(current.records).toHaveLength(0);
  });
});

describe("system injection side store", () => {
  let base: string;
  let savedConfigDir: string | undefined;
  let savedToolResultsDir: string | undefined;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "otherside-system-injection-test-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    savedToolResultsDir = process.env.OTHERSIDE_TOOL_RESULTS_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    process.env.OTHERSIDE_TOOL_RESULTS_DIR = join(base, "tool-results");
  });

  afterEach(() => {
    if (savedConfigDir === undefined) {
      delete process.env.OTHERSIDE_CONFIG_DIR;
    } else {
      process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    }
    if (savedToolResultsDir === undefined) {
      delete process.env.OTHERSIDE_TOOL_RESULTS_DIR;
    } else {
      process.env.OTHERSIDE_TOOL_RESULTS_DIR = savedToolResultsDir;
    }
    removeScratch(base);
  });

  it("keeps new system injections out of records and replays them from the side store", async () => {
    const session = new Session("system-injection-session", base);
    await appendRecord(session, {
      type: "injection_queued",
      ts: "2026-06-23T00:00:00.000Z",
      text: "system reminder",
      source: "system",
    });

    expect(session.records).toHaveLength(0);
    expect(session.systemInjections).toEqual([
      {
        kind: "queued",
        ts: "2026-06-23T00:00:00.000Z",
        text: "system reminder",
        afterUuid: null,
      },
    ]);
    const stored = loadSystemInjectionsForSession(session.id, session.cwd);
    expect(stored).toEqual(session.systemInjections);

    const replayed: string[] = [];
    replaySystemInjectionsFromRecords(
      [],
      {
        discardInjections: () => {},
        pushInjectionInMemoryOnly: (text: string) => replayed.push(text),
        restorePersistedInjection: (text: string) => replayed.push(text),
      } as never,
      stored,
    );
    expect(replayed).toEqual(["system reminder"]);

    const afterCompact: string[] = [];
    replaySystemInjectionsFromRecords(
      [
        {
          type: "compaction_mark",
          ts: "2026-06-23T00:00:01.000Z",
          summary_ref: "summary",
        },
      ],
      {
        discardInjections: () => {},
        pushInjectionInMemoryOnly: (text: string) => afterCompact.push(text),
        restorePersistedInjection: (text: string) => afterCompact.push(text),
      } as never,
      stored,
    );
    expect(afterCompact).toEqual([]);
  });

  it("rejects a persisted receipt without publishing it or damaging the next append", async () => {
    const session = new Session("rejected-receipt", base);
    await appendRecord(session, {
      type: "injection_queued",
      ts: "2026-07-20T00:00:00.000Z",
      text: "pending",
      source: "user",
      queueId: "q",
    });
    const before = session.chain.headUuid;
    let decisions = 0;
    await appendRecord(
      session,
      { type: "user_message", ts: "2026-07-20T00:00:01.000Z", content: "pending", queueId: "q" },
      {
        accept: () => {
          decisions += 1;
          return false;
        },
      },
    );
    expect(decisions).toBe(1);
    expect(session.chain.headUuid).toBe(before);
    expect(session.records.filter((record) => record.type === "user_message")).toHaveLength(0);
    await appendRecord(session, {
      type: "injection_queued",
      ts: "2026-07-20T00:00:02.000Z",
      text: "new arrival",
      source: "user",
      queueId: "new",
    });
    const loaded = await loadSessionForResume(session.id, base);
    expect(loaded.records.filter((record) => record.type === "user_message")).toHaveLength(0);
    expect(
      loaded.records
        .filter((record) => record.type === "injection_queued")
        .map((record) => record.text),
    ).toEqual(["pending", "new arrival"]);
  });

  it("keeps user injections in records for sync", async () => {
    const session = new Session("user-injection-session", base);
    await appendRecord(session, {
      type: "injection_queued",
      ts: "2026-06-23T00:00:00.000Z",
      text: "user reminder",
      source: "user",
    });

    expect(session.systemInjections).toHaveLength(0);
    expect(session.records).toHaveLength(1);
    expect(session.records[0]?.type).toBe("injection_queued");
  });

  it("spills compaction summaries in memory while keeping the transcript inline", async () => {
    const session = new Session("summary-spill-session", base);
    await appendRecord(session, {
      type: "compaction_mark",
      ts: "2026-06-23T00:00:00.000Z",
      summary_ref: "summary kept inline on disk",
      trigger: "auto",
    });

    const record = session.records[0];
    expect(record?.type).toBe("compaction_mark");
    if (record?.type !== "compaction_mark") throw new Error("expected compaction mark");
    expect(typeof record.summary_ref).toBe("object");
    const ref = record.summary_ref;
    if (typeof ref === "string") throw new Error("expected spilled compaction summary");
    expect(readFileSync(ref.filepath, "utf8")).toBe("summary kept inline on disk");

    const line = readFileSync(sessionPathForCwd(session.cwd, session.id), "utf8");
    expect(line).toContain("summary kept inline on disk");
    expect(line).not.toContain("spilled_compaction_summary");
  });
});
