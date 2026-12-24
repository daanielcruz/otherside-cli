import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentSpawnedAgentScope, withSpawnedAgentScope } from "@/engine/agents/agent-context.ts";
import * as backgroundTasks from "@/engine/background/tasks/background.ts";
import {
  clear as clearBackgroundTasks,
  startTask as startBackgroundTask,
} from "@/engine/background/tasks/background.ts";
import { bindWindowCall, localWindowTurn } from "@/engine/computer-use/access.ts";
import { manageWindow } from "@/engine/computer-use/mission.ts";
import {
  computerUseSignal,
  disableComputerUse,
  enableComputerUse,
} from "@/engine/computer-use/session.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import { turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import {
  INTERRUPT_MARKER,
  INTERRUPT_MESSAGE,
  INTERRUPTED_FEEDBACK,
  TOOL_INTERRUPT_MESSAGE,
} from "@/engine/queue/runtime/interruption-text.ts";
import { USER_REJECTED_TOOL_RESULT } from "@/engine/queue/runtime/rejection-text.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import {
  appendRecord,
  loadSessionForResume,
  Session,
  type SessionRecord,
  type UserMessageRecord,
} from "@/engine/session/index.ts";
import { enqueueWrite, offsetIndexForAppend } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import {
  revokeLastUnansweredUserMessage,
  unansweredUserSubmissionId,
} from "@/engine/session/revoke.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { sanitizeMessages } from "@/engine/translator/sanitize.ts";
import type { ErrorActionId, ErrorMeta } from "@/engine/transport/error-meta.ts";
import { promptSubmitContextBlock } from "@/harness/reminders/prompt-submit-context.ts";
import {
  answer as answerPermission,
  clear as clearPermissionQueue,
  mountPermissionPrompt,
  subscribe as subscribePermission,
} from "@/kernel/channels/permission.ts";
import { subscribeQueuedInputDrained } from "@/kernel/channels/session-events.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { createAutoClearDispatch } from "@/kernel/std/state/auto-clear-dispatch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { DrainedQueuedMessage, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";
import { RightNoticeKey } from "@/store/app-store/right-region-notices.ts";
import { appStore } from "@/store/index.ts";
import { createPasteStore } from "@/store/paste-store/index.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { startTranscriptWriterSubscriber } from "@/store/subscribers/transcript-writer.ts";
import { runSubmittedTurnRef } from "@/store/turn-run/index.ts";
import { activeToolsRef } from "@/store/turn-tracking/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createRequestBackgroundResume } from "@/ui/app/dispatch/background-resume.ts";
import { createErrorPanels } from "@/ui/app/dispatch/error-panels.ts";
import { createPromoteContinuation } from "@/ui/app/dispatch/promote-continuation.ts";
import type { PromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import { stopLiveTurn } from "@/ui/app/dispatch/stop-turn.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import {
  createRunSubmittedTurn,
  turnEndsWithCompletionLine,
} from "@/ui/app/dispatch/submitted-turn.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";
import {
  passingPromptHookGate,
  readFixtureScreening,
} from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPendingInputDrainer } from "@/ui/app/drain/pending-input-drainer.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";
import { createQueueHelpers } from "@/ui/app/drain/queue.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { renderSettledEntries } from "@/ui/transcript/string-view-transcript.ts";
import { makeDeps, makeSessionDeps } from "./dispatch-deps-fixture.ts";

it("blocks messages, shell input and commands after the conversation ends", async () => {
  const session = new Session("ended-cedar", "/fictional/project");
  session.endedByModel = true;
  const guard = new TurnGuard();
  const deps = makeSessionDeps(session, guard);
  const notices: string[] = [];
  let commands = 0;
  let flushed = 0;
  deps.flushDeferredPersistence = async () => {
    flushed++;
  };
  deps.setTranscript = (update) => {
    const rows = typeof update === "function" ? update([]) : update;
    notices.push(...rows.map((row) => row.text));
  };
  const submit = createRunSubmittedTurn(deps, {
    handleSlash: () => {
      commands++;
      return true;
    },
    requestBackgroundResume: () => {},
  });
  for (const input of ["Continue", "! pwd", "/help"]) await submit(input);
  expect(commands).toBe(0);
  expect(flushed).toBe(0);
  expect(session.records).toEqual([]);
  expect(notices).toEqual(
    Array(3).fill("Otherside ended the conversation. To continue, please start a new session."),
  );
  expect(guard.active).toBe(false);
});

it("runs a turn as the session when a helper agent's scope woke it", async () => {
  const session = new Session("woken-birch", "/fictional/project");
  const deps = makeSessionDeps(session, new TurnGuard());
  const scopes: unknown[] = [];
  deps.agent.runTurn = () => {
    scopes.push(currentSpawnedAgentScope());
    return (async function* () {})();
  };
  const submit = createRunSubmittedTurn(deps, {
    handleSlash: () => true,
    requestBackgroundResume: () => {},
  });
  await withSpawnedAgentScope(
    {
      agentId: "helper-1",
      depth: 1,
      parentSessionId: session.id,
      agentType: "subagent",
      subagentName: "helper",
    },
    () => submit("continue the work"),
  );
  expect(scopes).toEqual([undefined]);
});

it("keeps a reply settled and in context when its append fails, then recovers", async () => {
  const root = mkdtempSync(join(tmpdir(), "reply-write-"));
  const saved = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  const provider = providers.get("anthropic");
  const session = new Session("reply-write", root);
  const stopNotice = startTranscriptWriterSubscriber(session);
  const deps = makeSessionDeps(session, new TurnGuard());
  const host = turnHost(session.id, { cwd: root });
  host.deps.session = session;
  host.deps.broker = deps.broker;
  host.deps.config = { ...DEFAULT_CONFIG, memoryRecall: false };
  const requests: string[] = [];
  let rows: readonly import("@/engine/session/record/types.ts").TranscriptEntry[] = [];
  deps.setTranscript = (update) => {
    rows = typeof update === "function" ? update(rows) : [...update];
  };
  providers.register({
    ...provider,
    startStreamAttempt: () => {
      requests.push(JSON.stringify(session.messages));
      return {
        events: (async function* () {
          yield { kind: "message_start" as const, id: `reply-${requests.length}` };
          yield { kind: "text_delta" as const, text: "a reply that must remain visible" };
          yield { kind: "message_stop" as const, stop_reason: "stop" as const };
        })(),
        abort: () => {},
      };
    },
  });
  deps.agent.runTurn = (blocks, keyword) => runTurn(host, blocks, keyword);
  const append = fsPromises.appendFile;
  let fail = true;
  const write = spyOn(fsPromises, "appendFile").mockImplementation(async (...args) => {
    if (fail && String(args[1]).includes('"type":"assistant"')) {
      throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
    }
    return append(...args);
  });
  try {
    const submit = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });
    await submit("first prompt");
    expect(session.records.some((record) => record.type === "api_error")).toBe(false);
    expect(JSON.stringify(session.messages)).toContain("a reply that must remain visible");
    expect(
      rows.some((row) => row.kind === "assistant" && row.text.includes("must remain visible")),
    ).toBe(true);
    expect(session.transcriptWriterHealth.getState()?.code).toBe("ENOSPC");
    expect(
      appStore
        .getState()
        .rightRegion.persistents.find((notice) => notice.key === RightNoticeKey.transcriptWriter),
    ).toMatchObject({
      text: "Transcript writes are failing (disk full — ENOSPC)",
      dimSuffix: " · recent messages may not be saved for resume",
      priority: "high",
      refreshEveryMs: null,
    });
    expect(unansweredUserSubmissionId(session)).toBeNull();
    fail = false;
    await submit("second prompt");
    expect(requests.at(-1)).toContain("a reply that must remain visible");
    expect(session.transcriptWriterHealth.getState()).toBeNull();
    expect(
      appStore
        .getState()
        .rightRegion.persistents.some((notice) => notice.key === RightNoticeKey.transcriptWriter),
    ).toBe(false);
    expect(session.records.some((record) => record.type === "api_error")).toBe(false);
  } finally {
    stopNotice();
    write.mockRestore();
    providers.register(provider);
    if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = saved;
    removeScratch(root);
  }
});

beforeAll(() => registerAllProviders());

for (const path of ["exhaustion", "event", "rate", "billing"] as const) {
  it(`closes a terminal ${path} failure with exactly one completion line`, async () => {
    const root = mkdtempSync(join(tmpdir(), "terminal-completion-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const session = new Session("terminal-completion", root);
      const guard = new TurnGuard();
      const deps = makeSessionDeps(session, guard);
      let rows: readonly import("@/engine/session/record/types.ts").TranscriptEntry[] = [];
      deps.setTranscript = (update) => {
        rows = typeof update === "function" ? update(rows) : update;
      };
      const meta: ErrorMeta = {
        source: "stream-retry",
        errorClass: "api-retryable-exhausted",
        modal: false,
        retryable: false,
        title: "Request failed",
        summary: "fixture unavailable",
        rawDetail: "fixture unavailable",
        actions: [],
        providerContext: {
          provider: "anthropic",
          model: "fixture-model",
          status: 503,
          failure: path === "billing" ? "billing" : "transient",
          attempt: 10,
        },
      };
      deps.agent.runTurn = async function* () {
        if (path === "rate" || path === "billing")
          yield {
            kind: "quota_exhausted",
            provider: "anthropic",
            model: "fixture-model",
            resetEpochMs: null,
            message: "fixture unavailable",
            reason: path === "rate" ? "rate_limited" : "quota",
            meta,
          };
        else if (path === "event") yield { kind: "error", error: "fixture unavailable", meta };
        else
          throw new RequestRetryExhaustedError(
            "fixture unavailable",
            meta,
            new Error("fixture failure"),
          );
      };
      await createRunSubmittedTurn(deps, {
        handleSlash: () => false,
        requestBackgroundResume: () => {},
      })("accepted prompt");
      expect(rows.filter((row) => row.kind === "api_error")).toHaveLength(1);
      expect(rows.filter((row) => row.kind === "compact_done")).toHaveLength(1);
      expect(rows.at(-1)?.kind).toBe("compact_done");
      expect(guard.active).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
}

describe("the completion line of a turn that leaves background work running", () => {
  const completionLine = async (): Promise<string | undefined> => {
    const root = mkdtempSync(join(tmpdir(), "turn-still-running-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const deps = makeSessionDeps(new Session("turn-still-running", root), new TurnGuard());
      let rows: readonly import("@/engine/session/record/types.ts").TranscriptEntry[] = [];
      deps.setTranscript = (update) => {
        rows = typeof update === "function" ? update(rows) : update;
      };
      deps.agent.runTurn = async function* () {
        yield { kind: "turn_start", turn: 1 };
        yield { kind: "text_delta", text: "fixture answer" };
      };
      await createRunSubmittedTurn(deps, {
        handleSlash: () => false,
        requestBackgroundResume: () => {},
      })("accepted prompt");
      return rows.find((row) => row.kind === "compact_done")?.text;
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  };
  const backgroundShell = (command: string) =>
    startBackgroundTask({
      parentToolCallId: `call-${command}`,
      agentName: "shell",
      kind: "shell",
      description: command,
      isBackgrounded: true,
    });

  afterEach(() => clearBackgroundTasks());

  it("ends with the running shell", async () => {
    backgroundShell("sleep 60");

    expect(await completionLine()).toMatch(
      /^Floated for \d+s · done [^·]+ · 1 shell still running$/,
    );
  });

  it("counts every running shell", async () => {
    backgroundShell("sleep 60");
    backgroundShell("sleep 90");

    expect(await completionLine()).toEndWith(" · 2 shells still running");
  });

  it("ends at the done time when nothing runs in the background", async () => {
    expect(await completionLine()).toMatch(/^Floated for \d+s · done [^·]+$/);
  });
});

it("finishes an accepted turn when its diagnostic write fails and pins writer health", async () => {
  const root = mkdtempSync(join(tmpdir(), "turn-error-write-"));
  const saved = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  const session = new Session("turn-error-write", root);
  const stopNotice = startTranscriptWriterSubscriber(session);
  const guard = new TurnGuard();
  const deps = makeSessionDeps(session, guard);
  deps.agent.runTurn = async function* () {
    yield { kind: "error", error: "fixture failure" };
  };
  const append = fsPromises.appendFile;
  const write = spyOn(fsPromises, "appendFile").mockImplementation(async (...args) => {
    if (String(args[1]).includes('"isApiErrorMessage":true'))
      throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
    return append(...args);
  });
  try {
    const submit = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });
    await submit("accepted prompt");
    expect(guard.active).toBe(false);
    expect(session.records.at(-1)?.type).toBe("api_error");
    expect(session.transcriptWriterHealth.getState()?.code).toBe("ENOSPC");
    expect(
      appStore
        .getState()
        .rightRegion.persistents.some((notice) => notice.key === RightNoticeKey.transcriptWriter),
    ).toBe(true);
    expect(JSON.stringify(sessionRecordsToMessages(session.records))).toContain("accepted prompt");
    expect(JSON.stringify(sessionRecordsToMessages(session.records))).not.toContain(
      "fixture failure",
    );
    write.mockRestore();
    await submit("next prompt");
    expect(guard.active).toBe(false);
    expect(session.transcriptWriterHealth.getState()).toBeNull();
  } finally {
    stopNotice();
    write.mockRestore();
    if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = saved;
    removeScratch(root);
  }
});

for (const status of [400, 401, 403, 404, 413, 429, 500, 503, 529]) {
  for (const failurePath of ["event", "throw", "both"] as const) {
    it(`settles one display-only ${status} error and retains accepted input through the ${failurePath} path`, async () => {
      const root = mkdtempSync(join(tmpdir(), "turn-diagnostic-"));
      const saved = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = root;
      try {
        const session = new Session("turn-diagnostic", root);
        const deps = makeSessionDeps(session, new TurnGuard());
        let rows: readonly import("@/engine/session/record/types.ts").TranscriptEntry[] = [];
        deps.setTranscript = (update) => {
          rows = typeof update === "function" ? update(rows) : update;
        };
        const meta: ErrorMeta = {
          source: "stream-retry",
          errorClass: "other",
          modal: true,
          retryable: false,
          title: "Request failed",
          summary: "fixture rejection",
          rawDetail: "fixture rejection",
          actions: [],
          providerContext: {
            provider: "anthropic",
            model: "fixture-model",
            status,
            failure: "rejected",
          },
        };
        deps.agent.runTurn = async function* () {
          if (failurePath !== "throw") yield { kind: "error", error: "fixture rejection", meta };
          if (failurePath !== "event")
            throw Object.assign(new Error("fixture rejection"), { status });
        };
        const submit = createRunSubmittedTurn(deps, {
          handleSlash: () => false,
          requestBackgroundResume: () => {},
        });
        await submit("accepted prompt");
        expect(rows.filter((row) => row.kind === "api_error")).toHaveLength(1);
        if (failurePath === "event")
          expect(rows.some((row) => row.kind === "compact_done")).toBe(true);
        expect(session.records.filter((record) => record.type === "api_error")).toHaveLength(1);
        expect(session.records.some((record) => record.type === "user_message")).toBe(true);
        const loaded = await loadSessionForResume(session.id, root);
        expect(JSON.stringify(sessionRecordsToMessages(loaded.records))).toContain(
          "accepted prompt",
        );
        expect(JSON.stringify(sessionRecordsToMessages(loaded.records))).not.toContain(
          "fixture rejection",
        );
      } finally {
        if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = saved;
        removeScratch(root);
      }
    });
  }
}

/**
 * Prompts sent together in one request: each its own
 * text block, every one but the last ending its line.
 */
function sentTogether(texts: readonly string[]): ContentBlock[] {
  return texts.map((text, index) => ({
    type: "text" as const,
    text: index < texts.length - 1 ? `${text}\n` : text,
  }));
}

describe("runSubmittedTurn queued batches", () => {
  it("revokes one accepted submission without removing adjacent input", async () => {
    const root = mkdtempSync(join(tmpdir(), "queued-restore-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    try {
      const session = new Session("queued-restore", root);
      const records: UserMessageRecord[] = ["first", "second", "third"].map((content) => ({
        type: "user_message",
        ts: "2026-01-01T00:00:00Z",
        content,
        queueId: content,
        submissionId: "batch-input",
      }));
      for (const record of records) await appendRecord(session, record);
      const later: UserMessageRecord = {
        type: "user_message",
        ts: "2026-01-01T00:00:01Z",
        content: "third",
        submissionId: "later-input",
      };
      await appendRecord(session, later);
      session.messages.push(...sessionRecordsToMessages(session.records));
      expect(revokeLastUnansweredUserMessage(session, "batch-input")).toBe(true);
      expect(session.messages).toEqual([
        { role: "user", id: "later-input", content: [{ type: "text", text: "third" }] },
      ]);
      await enqueueWrite(sessionPathForCwd(root, session.id), async () => {});
      const loaded = await loadSessionForResume(session.id, root);
      expect(
        loaded.records
          .filter((record) => record.type === "user_message")
          .map((record) => record.submissionId),
      ).toEqual(["later-input"]);
    } finally {
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });

  for (const multimodal of [false, true]) {
    it(`retains the accepted ${multimodal ? "multimodal" : "text"} batch after a turn error without resurrecting its queue`, async () => {
      const root = mkdtempSync(join(tmpdir(), "queued-error-dismiss-"));
      const saved = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = root;
      const provider = providers.get("anthropic");
      try {
        const session = new Session("queued-error-dismiss", root);
        const deps = makeSessionDeps(session, new TurnGuard());
        const host = turnHost(session.id, { cwd: root });
        host.deps.session = session;
        host.deps.broker = deps.broker;
        host.deps.config = { ...DEFAULT_CONFIG, memoryRecall: false };
        const requests: string[] = [];
        providers.register({
          ...provider,
          startStreamAttempt: () => {
            requests.push(JSON.stringify(session.messages));
            if (requests.length === 1)
              throw Object.assign(new Error("fixture bad request"), { status: 400 });
            return {
              events: (async function* () {
                yield { kind: "message_start" as const, id: "fixture-answer" };
                yield { kind: "text_delta" as const, text: "fixture answer" };
                yield { kind: "message_stop" as const, stop_reason: "stop" as const };
              })(),
              abort: () => {},
            };
          },
        });
        deps.agent.runTurn = (blocks, keyword) => runTurn(host, blocks, keyword);
        await appendRecord(session, {
          type: "user_message",
          ts: "2026-01-01T00:00:00Z",
          content: "seed",
          submissionId: "seed-input",
        });
        await appendRecord(session, {
          type: "assistant_message",
          ts: "2026-01-01T00:00:01Z",
          content: "seed answer",
        });
        session.messages.push(...sessionRecordsToMessages(session.records));
        const seedRecords = [...session.records];
        const entries = ["first", "second", "third"].map((text) => ({
          id: text,
          text,
          expanded: text,
          blocks: [
            { type: "text" as const, text },
            ...(multimodal
              ? [
                  {
                    type: "image" as const,
                    source: {
                      type: "base64" as const,
                      media_type: "image/png" as const,
                      data: "fixture-image",
                    },
                  },
                ]
              : []),
          ],
          remotePayload: { queueId: text, attachments: [{ name: "fixture.png" }] },
        }));
        for (const entry of entries) {
          await appendRecord(session, {
            type: "injection_queued",
            ts: "2026-01-01T00:00:02Z",
            source: "user",
            text: entry.text,
            queueId: entry.id,
            blocks: entry.blocks,
            remotePayload: entry.remotePayload,
          });
        }
        const run = createRunSubmittedTurn(deps, {
          handleSlash: () => false,
          requestBackgroundResume: () => {},
        });
        await run("first\nsecond\nthird", { queuedEntries: entries });
        expect(requests).toHaveLength(1);
        expect(session.records.filter((record) => record.type === "api_error")).toHaveLength(1);
        const rejected = session.records.filter(
          (record): record is UserMessageRecord =>
            record.type === "user_message" && !!record.queueId,
        );
        const identity = rejected[0]?.submissionId;
        expect(identity).toBeString();
        expect(session.records.some((record) => record.type === "user_message")).toBe(true);
        expect(rejected.map((record) => record.submissionId)).toEqual([
          identity,
          identity,
          identity,
        ]);
        const loadedBefore = await loadSessionForResume(session.id, root);
        expect(
          sessionRecordsToMessages(loadedBefore.records).filter(
            (message) => message.id === identity,
          ),
        ).toHaveLength(1);
        // Equal text on a later submission does not replace an accepted batch.
        await appendRecord(session, {
          type: "user_message",
          ts: "2026-01-01T00:00:03Z",
          content: "third",
          submissionId: "later-input",
        });
        session.messages.push({
          role: "user",
          id: "later-input",
          content: [{ type: "text", text: "third" }],
        });
        const successor = session.records.at(-1);
        expect(session.records.some((record) => record.type === "user_message")).toBe(true);
        const path = sessionPathForCwd(root, session.id);
        await enqueueWrite(path, async () => {});
        const loaded = await loadSessionForResume(session.id, root);
        expect(
          loaded.records
            .filter((record) => record.type === "user_message")
            .map((record) => record.content),
        ).toEqual(["seed", "first", "second", "third", "third"]);
        expect(JSON.stringify(sessionRecordsToMessages(loaded.records))).not.toContain(
          "fixture bad request",
        );
        expect(
          loaded.records.flatMap((record) =>
            record.type === "user_message" && record.queueId ? [record.queueId] : [],
          ),
        ).toEqual(["first", "second", "third"]);
        expect(session.records.slice(0, 2)).toEqual(seedRecords);
        const index = await offsetIndexForAppend(path);
        const noticeRecords = loaded.records.filter(
          (record) =>
            record.type === "attachment" &&
            (record.attachment.type === "availability_notice" ||
              record.attachment.type === "conversation_opening" ||
              record.attachment.type === "opening_notice"),
        );
        expect(index.byUuid.size).toBe(7 + noticeRecords.length);
        for (const record of rejected) expect(index.byUuid.has(record.uuid ?? "")).toBe(true);
        expect(session.chain.headUuid).toBe(
          successor && "uuid" in successor ? (successor.uuid ?? null) : null,
        );
        const raw = (await fsPromises.readFile(path, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const successorLine = raw.find(
          (line) => line.uuid === (successor && "uuid" in successor ? successor.uuid : undefined),
        );
        const keptBefore = loaded.records.find((record) => record.type === "api_error");
        expect(successorLine.parentUuid).toBe(
          keptBefore && "uuid" in keptBefore ? keptBefore.uuid : undefined,
        );
        await run("/fixture/next");
        expect(requests).toHaveLength(2);
        if (multimodal) expect(requests.at(-1)).toContain("fixture-image");
        expect(requests.at(-1)).toContain('"text":"first');
        expect(requests.at(-1)).toContain('"text":"second');
        expect(requests.at(-1)).toContain('"text":"third');
        expect(requests.at(-1)).not.toContain("fixture bad request");
      } finally {
        providers.register(provider);
        if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = saved;
        removeScratch(root);
      }
    });
  }

  it("promotes three pending prompts together after a normal turn finishes", async () => {
    const root = mkdtempSync(join(tmpdir(), "queued-post-turn-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    try {
      const session = new Session("queued-post-turn", root);
      const deps = makeSessionDeps(session, new TurnGuard());
      deps.postTurnDrain = createPostTurnDrain(readFixtureScreening);
      const requests: (string | ContentBlock[])[] = [];
      deps.agent.runTurn = async function* (blocks) {
        requests.push(blocks);
        if (requests.length === 1) {
          for (const text of ["first", "second", "third"]) {
            queueActions.push({ id: text, text, expanded: text });
          }
        }
        yield { kind: "turn_start", turn: 1 };
      };
      const run = createRunSubmittedTurn(deps, {
        handleSlash: () => false,
        requestBackgroundResume: () => {},
      });
      await run("/fixture/path");
      expect(session.records.some((record) => record.type === "api_error")).toBe(false);
      expect(requests).toEqual([
        [{ type: "text", text: "/fixture/path" }],
        sentTogether(["first", "second", "third"]),
      ]);
      expect(getQueueMessages()).toHaveLength(0);
      expect(
        session.records
          .filter((record) => record.type === "user_message")
          .map((record) => record.queueId),
      ).toEqual([undefined, "first", "second", "third"]);
    } finally {
      queueActions.clear();
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });

  it("executes a queued bash barrier locally and sends only its wrapped result", async () => {
    const root = mkdtempSync(join(tmpdir(), "queued-bash-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    try {
      const session = new Session("queued-bash", root);
      const guard = new TurnGuard();
      const deps = makeSessionDeps(session, guard);
      const requests: (string | ContentBlock[])[] = [];
      deps.agent.runTurn = async function* (blocks) {
        requests.push(blocks);
        yield { kind: "turn_start", turn: 1 };
      };
      let rows: DispatchLoopDeps["transcript"] = [];
      deps.setTranscript = (update) => {
        rows = typeof update === "function" ? update([...rows]) : update;
      };
      const command = "!printf queue-fixture";
      // Queued commands can carry pre-expanded blocks, but those must never
      // bypass local execution or be concatenated with later prompts.
      queueActions.push({
        id: "bash",
        text: command,
        expanded: command,
        blocks: [{ type: "text", text: command }],
      });
      queueActions.push({ id: "after", text: "after", expanded: "after" });
      const run = createRunSubmittedTurn(deps, {
        handleSlash: () => false,
        requestBackgroundResume: () => {},
      });
      const promote = createPromoteContinuation({
        readScreening: readFixtureScreening,
        session,
        currentConfig: () => DEFAULT_CONFIG,
        setTranscript: deps.setTranscript,
        showDismissibleError: deps.showDismissibleError,
        turnGuard: guard,
        handleSlash: () => false,
        runSubmittedTurn: run,
        requestBackgroundResume: () => {},
        promptHookGate: async (_text, submit) => {
          await submit([]);
          return true;
        },
      });
      expect(await promote(createPostTurnDrain(readFixtureScreening)())).toBe(true);
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests[0])).toContain(
        "<bash-input>printf queue-fixture</bash-input>",
      );
      expect(JSON.stringify(requests[0])).toContain("<bash-stdout>queue-fixture</bash-stdout>");
      expect(JSON.stringify(requests[0])).not.toContain("after");
      expect(rows[0]?.kind).toBe("bash_input");
      expect(rows[0]?.text).toBe("printf queue-fixture");
      expect(getQueueMessages().map((entry) => entry.id)).toEqual(["after"]);
    } finally {
      resetShellSnapshotForTests();
      queueActions.clear();
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });

  it("sends three multimodal prompts in one request with individual records, rows, and receipts", async () => {
    const root = mkdtempSync(join(tmpdir(), "queued-batch-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const receipts: DrainedQueuedMessage[][] = [];
    const unsubscribe = subscribeQueuedInputDrained((messages) => receipts.push([...messages]));
    try {
      const session = new Session("queued-batch", root);
      const image: ContentBlock = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "fixture-image" },
      };
      const entries = [
        {
          id: "one",
          text: "first",
          expanded: "first",
          blocks: [{ type: "text" as const, text: "first block" }, image],
        },
        {
          id: "two",
          text: "second",
          expanded: "second",
          blocks: [{ type: "text" as const, text: "second block" }],
          pastedImages: [{ id: 7, data: "fixture-paste", mediaType: "image/png" }],
          remotePayload: { queueId: "two", attachments: [{ name: "fixture.png" }] },
        },
        { id: "three", text: "third", expanded: "third", hookContext: ["hook context"] },
      ];
      for (const entry of entries) queueActions.push(entry);
      const guard = new TurnGuard();
      const deps = makeSessionDeps(session, guard);
      const requests: ContentBlock[][] = [];
      deps.agent.runTurn = async function* (blocks) {
        if (typeof blocks === "string") throw new Error("Expected content blocks");
        requests.push(blocks);
        yield { kind: "turn_start", turn: 1 };
      };
      let rows: DispatchLoopDeps["transcript"] = [];
      deps.setTranscript = (update) => {
        rows = typeof update === "function" ? update([...rows]) : update;
      };
      const run = createRunSubmittedTurn(deps, {
        handleSlash: () => false,
        requestBackgroundResume: () => {},
      });
      let accepted = 0;
      await run("first\nsecond\nthird", {
        queuedEntries: entries,
        onAccepted: () => {
          accepted += 1;
          queueActions.removeByIds(entries.map((entry) => entry.id));
        },
      });
      expect(session.records.some((record) => record.type === "api_error")).toBe(false);
      expect(requests).toEqual([
        [
          { type: "text", text: "first block" },
          image,
          { type: "text", text: "second block\n" },
          { type: "text", text: "third" },
          promptSubmitContextBlock(["hook context"]),
        ],
      ]);
      expect(accepted).toBe(1);
      const records = session.records.filter((record) => record.type === "user_message");
      expect(records.map((record) => [record.queueId, record.content])).toEqual([
        ["one", "first"],
        ["two", "second"],
        ["three", "third"],
      ]);
      expect(new Set(records.map((record) => record.uuid)).size).toBe(3);
      expect(records[0]?.inlineImages).toEqual([image]);
      expect(records[1]?.pastedImages).toEqual(entries[1]?.pastedImages);
      expect(records[1]?.attachments).toEqual([{ name: "fixture.png" }]);
      expect(records[1]?.isRemote).toBe(true);
      expect(rows.map((row) => [row.text, row.anchor])).toEqual(
        records.map((record) => [record.content, record.uuid]),
      );
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.map((message) => message.queueId)).toEqual(["one", "two", "three"]);
      expect(receipts[0]?.[1]?.remotePayload).toEqual(entries[1]?.remotePayload);
      const loaded = await loadSessionForResume(session.id, root);
      expect(
        loaded.records
          .filter((record) => record.type === "user_message")
          .map((record) => record.queueId),
      ).toEqual(["one", "two", "three"]);
      expect(
        sanitizeMessages(sessionRecordsToMessages(loaded.records)).map(({ role, content }) => ({
          role,
          content,
        })),
      ).toEqual(sanitizeMessages([{ role: "user", content: requests[0] ?? [] }]));
      expect(getQueueMessages()).toHaveLength(0);
    } finally {
      unsubscribe();
      queueActions.clear();
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
});

describe("runSubmittedTurn preflight cancellation", () => {
  for (const outcome of ["cancellation", "partial-write-failure"] as const) {
    it(`keeps the entire batch queued and unrecorded after ${outcome} at the writer barrier`, async () => {
      const root = mkdtempSync(join(tmpdir(), "queued-acceptance-"));
      const saved = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
      const barrier = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const originalAppend = fsPromises.appendFile;
      const appendSpy = spyOn(fsPromises, "appendFile");
      try {
        const session = new Session("queued-cancel-write", root);
        const entries = ["first", "second", "third"].map((text, index) => ({
          id: `pending-${text}`,
          text,
          expanded: text,
          blocks: [{ type: "text" as const, text }],
          pastedImages: [{ id: index, data: "fixture-image", mediaType: "image/png" }],
          remotePayload: { queueId: `pending-${text}`, attachments: [{ name: "fixture.png" }] },
        }));
        for (const entry of entries) {
          queueActions.push(entry);
          await appendRecord(session, {
            type: "injection_queued",
            ts: new Date().toISOString(),
            source: "user",
            text: entry.expanded,
            queueId: entry.id,
          });
        }
        appendSpy.mockImplementationOnce(async (file, data, options) => {
          const payload = outcome === "partial-write-failure" ? String(data).slice(0, 40) : data;
          await originalAppend(file, payload, options);
          entered.resolve();
          await barrier.promise;
          if (outcome === "partial-write-failure") throw new Error("fixture partial write failure");
        });
        const guard = new TurnGuard();
        const deps = makeSessionDeps(session, guard);
        let began = 0;
        deps.turnLifecycle.beginTurn = () => {
          began += 1;
        };
        const run = createRunSubmittedTurn(deps, {
          handleSlash: () => false,
          requestBackgroundResume: () => {},
        });
        let receipts = 0;
        const pending = run(entries.map((entry) => entry.expanded).join("\n"), {
          queuedEntries: entries,
          onAccepted: () => {
            receipts += 1;
            queueActions.removeByIds(entries.map((entry) => entry.id));
          },
        });
        await entered.promise;
        let newer: ReturnType<TurnGuard["reserve"]> = null;
        if (outcome === "cancellation") {
          guard.abort();
          newer = guard.reserve();
        }
        barrier.resolve();
        if (outcome === "cancellation") await pending;
        else await expect(pending).rejects.toThrow("fixture partial write failure");
        appendSpy.mockRestore();
        expect(began).toBe(0);
        if (newer) expect(guard.owns(newer)).toBe(true);
        else expect(guard.active).toBe(false);
        expect(receipts).toBe(0);
        expect(getQueueMessages().map((message) => message.id)).toEqual(
          entries.map((entry) => entry.id),
        );
        expect(session.records.filter((record) => record.type === "user_message")).toHaveLength(0);
        const loaded = await loadSessionForResume(session.id, root);
        expect(loaded.records.filter((record) => record.type === "user_message")).toHaveLength(0);
      } finally {
        appendSpy.mockRestore();
        barrier.resolve();
        queueActions.clear();
        if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = saved;
        removeScratch(root);
      }
    });
  }
  it("does not steal another dispatcher's reservation", async () => {
    const guard = new TurnGuard();
    const ticket = guard.reserve()!;
    let flushes = 0;
    const run = createRunSubmittedTurn(
      makeDeps(guard, async () => {
        flushes += 1;
      }),
      {
        handleSlash: () => false,
        requestBackgroundResume: () => {},
      },
    );
    await run("hello");
    expect(flushes).toBe(0);
    expect(guard.owns(ticket)).toBe(true);
  });

  it("rejects cancel during flush without releasing a newer ticket", async () => {
    const guard = new TurnGuard();
    const entered = Promise.withResolvers<void>();
    const flush = Promise.withResolvers<void>();
    let began = 0;
    const deps = makeDeps(guard, async () => {
      entered.resolve();
      await flush.promise;
    });
    deps.turnLifecycle.beginTurn = () => {
      began += 1;
    };
    const run = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });
    const pending = run("hello");
    await entered.promise;
    guard.abort();
    const fresh = guard.reserve()!;
    flush.resolve();
    await pending;
    expect(began).toBe(0);
    expect(guard.owns(fresh)).toBe(true);
  });

  it("releases its own reservation after a failed flush", async () => {
    const guard = new TurnGuard();
    const run = createRunSubmittedTurn(
      makeDeps(guard, async () => {
        throw new Error("fixture write failure");
      }),
      {
        handleSlash: () => false,
        requestBackgroundResume: () => {},
      },
    );
    await expect(run("hello")).rejects.toThrow("fixture write failure");
    expect(guard.active).toBe(false);
  });
});

describe("runSubmittedTurn active-turn queued input", () => {
  const PROMPT = "fixture prompt";
  const REPLY = "fixture reply";
  const QUEUED_TEXTS = ["first queued", "second queued"];
  /** How the first round ends: a reply, or a round of tool calls whose results follow. */
  type FirstRound = "reply" | "tool round" | "slow command" | "call still streaming";
  const STREAMED_TEXT = "Let me run it.";
  const SLOW_CALL_ID = "fixture-slow-command";
  const SLOW_TOOL = "FixtureSlowCommand";

  /**
   * The prompt, the first round's output, the queued input and the interruption
   * marker, in the order the model reads them: the conversation as it goes out,
   * each tool result next to the call it answers.
   */
  function readingOrder(messages: readonly Message[]): string[] {
    const tracked = new Set([PROMPT, REPLY, INTERRUPT_MARKER, ...QUEUED_TEXTS]);
    return sanitizeMessages([...messages]).flatMap((message) =>
      message.content.flatMap((block) => {
        if (block.type === "tool_use" || block.type === "tool_result") return [block.type];
        if (block.type !== "text") return [];
        if (tracked.has(block.text)) return [block.text];
        return QUEUED_TEXTS.filter((text) =>
          block.text.startsWith(`The user sent a new message while you were working:\n${text}\n\n`),
        );
      }),
    );
  }

  /** Where each queued id stands in a conversation: recorded as delivered, and read by the model. */
  function deliveryById(
    queuedIds: readonly string[],
    records: readonly SessionRecord[],
    messages: readonly Message[],
  ) {
    const idByText = new Map(QUEUED_TEXTS.map((text, index) => [text, queuedIds[index]]));
    return {
      recorded: records.flatMap((record) =>
        record.type === "user_message" && record.queueId ? [record.queueId] : [],
      ),
      read: readingOrder(messages).flatMap((text) => idByText.get(text) ?? []),
    };
  }

  /** The ids the user queued, in the order they were queued. */
  function queuedIdsOf(records: readonly SessionRecord[]): string[] {
    return records.flatMap((record) =>
      record.type === "injection_queued" && record.queueId ? [record.queueId] : [],
    );
  }

  type ScriptedStream = (
    call: number,
    ctx: { abortSignal?: AbortSignal },
  ) => AsyncGenerator<ProviderEvent>;

  /**
   * A real turn loop, drainer, queue and session writer. The first round streams
   * while the user queues two prompts; how it ends decides where they go.
   */
  function activeTurnHarness(
    name: string,
    firstRoundEnd: FirstRound,
    laterCalls: ScriptedStream,
    afterTurn: "hold" | "promote" = "hold",
  ) {
    const root = mkdtempSync(join(tmpdir(), `${name}-`));
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const provider = providers.get("anthropic");
    const session = new Session(name, root);
    const guard = new TurnGuard();
    const deps = makeSessionDeps(session, guard);
    // The first round's tool call runs without asking for permission.
    const route = deps.broker.read();
    deps.broker.read = () => ({ ...route, permissionMode: "yolo" });
    deps.transcriptBatch = makeMacrotaskBatch();
    const agent = new Agent({
      broker: deps.broker,
      session,
      config: { ...DEFAULT_CONFIG, memoryRecall: false },
    });
    deps.agent = agent;
    deps.pendingInputDrainer = createPendingInputDrainer({
      promptHookGate: passingPromptHookGate,
      readScreening: readFixtureScreening,
    });
    // What is still queued when the turn ends is sent next only when asked; most
    // cases here hold it to read where it stands.
    if (afterTurn === "promote") deps.postTurnDrain = createPostTurnDrain(readFixtureScreening);
    let rows: DispatchLoopDeps["transcript"] = [];
    deps.setTranscript = (update) => {
      rows = typeof update === "function" ? update([...rows]) : update;
    };
    const { pushQueued } = createQueueHelpers({
      pasteStoreRef: { current: createPasteStore(session.id) },
      session,
      broker: deps.broker,
      compactTerminalRef: { current: false },
      currentConfig: () => DEFAULT_CONFIG,
    });
    const callStreamed = Promise.withResolvers<void>();
    const replyEnds = Promise.withResolvers<void>();
    const firstRound = async function* (): AsyncGenerator<ProviderEvent> {
      yield { kind: "message_start", id: "fixture-first-round" };
      for (const text of QUEUED_TEXTS) pushQueued(text);
      if (firstRoundEnd === "reply") {
        yield { kind: "text_delta", text: REPLY };
        yield { kind: "message_stop", stop_reason: "stop" };
        return;
      }
      if (firstRoundEnd === "call still streaming") {
        yield { kind: "text_delta", text: STREAMED_TEXT };
        yield { kind: "tool_call_complete", id: SLOW_CALL_ID, name: SLOW_TOOL, input: {} };
        // The reply's call has streamed; the reply itself has not ended.
        callStreamed.resolve();
        await replyEnds.promise;
        yield { kind: "message_stop", stop_reason: "tool_calls" };
        return;
      }
      if (firstRoundEnd === "slow command") {
        yield { kind: "tool_call_complete", id: SLOW_CALL_ID, name: SLOW_TOOL, input: {} };
      } else {
        yield { kind: "tool_call_complete", id: "fixture-call", name: "NoSuchTool", input: {} };
      }
      yield { kind: "message_stop", stop_reason: "tool_calls" };
    };
    const requestBodies: string[] = [];
    let calls = 0;
    providers.register({
      ...provider,
      startStreamAttempt: (ctx, body) => {
        calls += 1;
        requestBodies.push(JSON.stringify(body));
        const call = calls;
        return { events: call === 1 ? firstRound() : laterCalls(call, ctx), abort: () => {} };
      },
    });
    sessionTitleActions.setAttempted(true);
    // The live reply as the dispatcher's own stop reads it.
    const live = { streamingText: "", committedLen: 0, streamingId: null as string | null };
    deps.setStreamingText = (value) => {
      live.streamingText = typeof value === "function" ? value(live.streamingText) : value;
    };
    deps.setStreamingCommittedLen = (value) => {
      live.committedLen = typeof value === "function" ? value(live.committedLen) : value;
    };
    deps.setStreamingId = (value) => {
      live.streamingId = typeof value === "function" ? value(live.streamingId) : value;
    };
    const run = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });
    // Esc on an empty prompt: the dispatcher's own stop, on the guard, the agent
    // and the conversation.
    const pressEscape = (): void => {
      deps.transcriptBatch.flushNow();
      stopLiveTurn({
        session,
        turnGuard: guard,
        agent,
        setters: {
          setTranscript: deps.setTranscript,
          setStreamingId: deps.setStreamingId,
          setStreamingText: deps.setStreamingText,
          setStreamingThinking: () => {},
          setStreamingCommittedLen: deps.setStreamingCommittedLen,
        },
        entries: rows,
        live: { ...live },
        route: { provider: "anthropic", model: "claude-sonnet-5" },
        showFeedback: true,
        compactRunning: false,
        nextId: (prefix) => prefix,
        nowIso: new Date().toISOString(),
        prepareInputRestore: () => {},
        abortOwnedWork: () => {},
      });
    };
    const settledWrites = () => enqueueWrite(sessionPathForCwd(root, session.id), async () => {});
    const userRows = () => rows.filter((row) => row.kind === "user").map((row) => row.text);
    const dispose = (): void => {
      providers.register(provider);
      sessionTitleActions.setAttempted(false);
      queueActions.clear();
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
      removeScratch(root);
    };
    return {
      root,
      session,
      run,
      pressEscape,
      callStreamed: callStreamed.promise,
      endReply: () => replyEnds.resolve(),
      settledWrites,
      rows: () => rows,
      userRows,
      requestBodies,
      dispose,
    };
  }

  /**
   * Holds the session writer on the first write that carries a queued prompt's
   * delivery record, until released. Every other write passes straight through.
   */
  function holdReceiptWrite(outcome: "written" | "partial-write-failure") {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const appendSpy = spyOn(fsPromises, "appendFile");
    let held = false;
    appendSpy.mockImplementation(async (file, data) => {
      const path = String(file);
      const payload = String(data);
      const isReceipt = payload
        .split("\n")
        .some((line) => line.startsWith('{"type":"user"') && line.includes(QUEUED_TEXTS[0] ?? ""));
      if (held || !isReceipt) return appendFileSync(path, payload, "utf8");
      held = true;
      entered.resolve();
      await release.promise;
      if (outcome === "written") return appendFileSync(path, payload, "utf8");
      appendFileSync(path, payload.slice(0, 40), "utf8");
      throw new Error("fixture receipt write failure");
    });
    return {
      entered: entered.promise,
      release: () => release.resolve(),
      restore: () => {
        release.resolve();
        appendSpy.mockRestore();
      },
    };
  }

  const unexpectedCall: ScriptedStream = (call) => {
    throw new Error(`unexpected provider call ${call}`);
  };

  for (const outcome of ["Esc", "partial-write-failure"] as const) {
    it(`keeps every id selected at the tool results queued and unread after ${outcome} at the receipt barrier`, async () => {
      const harness = activeTurnHarness(`active-drain-${outcome}`, "tool round", unexpectedCall);
      const barrier = holdReceiptWrite(outcome === "Esc" ? "written" : "partial-write-failure");
      try {
        const pending = harness.run(PROMPT);
        await barrier.entered;
        const queuedIds = queuedIdsOf(harness.session.records);
        expect(queuedIds).toHaveLength(QUEUED_TEXTS.length);
        if (outcome === "Esc") harness.pressEscape();
        barrier.release();
        await pending;
        barrier.restore();
        await harness.settledWrites();

        expect(harness.requestBodies).toHaveLength(1);
        expect(getQueueMessages().map((entry) => entry.id)).toEqual(queuedIds);
        expect(deliveryById(queuedIds, harness.session.records, harness.session.messages)).toEqual({
          recorded: [],
          read: [],
        });
        expect(harness.userRows()).toEqual([PROMPT]);

        const loaded = await loadSessionForResume(harness.session.id, harness.root);
        const resumedMessages = sessionRecordsToMessages(loaded.records);
        expect(deliveryById(queuedIds, loaded.records, resumedMessages)).toEqual({
          recorded: [],
          read: [],
        });
        expect(readingOrder(resumedMessages)).toEqual(readingOrder(harness.session.messages));
      } finally {
        barrier.restore();
        harness.dispose();
      }
    });
  }

  it("does not let prompts behind a queued command overtake it during the first reply after Esc", async () => {
    const harness = activeTurnHarness("after-esc-command-order", "reply", async function* () {
      yield { kind: "message_start", id: "unexpected-continuation" };
      yield { kind: "text_delta", text: "Unexpected continuation." };
      yield { kind: "message_stop", stop_reason: "stop" };
    });
    try {
      queueActions.push({ id: "command", text: "/version", expanded: "/version" });
      await harness.run("p one");
      expect(harness.requestBodies).toHaveLength(1);
      expect(getQueueMessages().map((entry) => entry.expanded)).toEqual([
        "/version",
        ...QUEUED_TEXTS,
      ]);
      expect(
        harness.session.records
          .filter((record) => record.type === "user_message")
          .map((record) => record.content),
      ).toEqual(["p one"]);
    } finally {
      harness.dispose();
    }
  });

  it("keeps a batch delivered at the tool results read once and receipted when Esc lands before the model answers", async () => {
    const responding = Promise.withResolvers<void>();
    const harness = activeTurnHarness(
      "active-drain-answer",
      "tool round",
      async function* (_call, ctx) {
        yield { kind: "message_start", id: "fixture-held-answer" };
        responding.resolve();
        await new Promise<never>((_resolve, reject) => {
          ctx.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      },
    );
    try {
      const pending = harness.run(PROMPT);
      await responding.promise;
      const queuedIds = queuedIdsOf(harness.session.records);
      expect(queuedIds).toHaveLength(QUEUED_TEXTS.length);
      const beforeEsc = await loadSessionForResume(harness.session.id, harness.root);
      expect(deliveryById(queuedIds, beforeEsc.records, []).recorded).toEqual(queuedIds);
      for (const text of QUEUED_TEXTS) {
        expect(harness.requestBodies[1]?.split(`working:\\n${text}\\n\\n`).length).toBe(2);
      }
      harness.pressEscape();
      await pending;
      await harness.settledWrites();

      expect(harness.requestBodies).toHaveLength(2);
      expect(getQueueMessages()).toEqual([]);
      expect(deliveryById(queuedIds, harness.session.records, harness.session.messages)).toEqual({
        recorded: queuedIds,
        read: queuedIds,
      });
      expect(harness.userRows()).toEqual([PROMPT, ...QUEUED_TEXTS]);
      expect(readingOrder(harness.session.messages)).toEqual([
        PROMPT,
        "tool_use",
        "tool_result",
        ...QUEUED_TEXTS,
        INTERRUPT_MARKER,
      ]);

      const loaded = await loadSessionForResume(harness.session.id, harness.root);
      const resumedMessages = sessionRecordsToMessages(loaded.records);
      expect(deliveryById(queuedIds, loaded.records, resumedMessages)).toEqual({
        recorded: queuedIds,
        read: queuedIds,
      });
      expect(readingOrder(resumedMessages)).toEqual(readingOrder(harness.session.messages));
    } finally {
      harness.dispose();
    }
  });

  it("keeps the reply and marks the turn interrupted when Esc lands while a call still streams", async () => {
    const harness = activeTurnHarness(
      "esc-while-call-streams",
      "call still streaming",
      unexpectedCall,
    );
    try {
      const pending = harness.run(PROMPT);
      await harness.callStreamed;
      harness.pressEscape();
      harness.endReply();
      await pending;
      await harness.settledWrites();

      // The call never reached the conversation, so it has no row of its own.
      expect(harness.rows().filter((row) => row.kind === "tool")).toEqual([]);
      expect(harness.rows().map((row) => [row.kind, row.text])).toContainEqual([
        "assistant",
        STREAMED_TEXT,
      ]);
      expect(harness.rows().map((row) => [row.kind, row.text])).toContainEqual([
        "system",
        INTERRUPT_MESSAGE,
      ]);
      const sent = harness.session.messages.flatMap((message) =>
        message.content.flatMap((block) =>
          block.type === "text"
            ? [`${message.role}:${block.text}`]
            : [`${message.role}:${block.type}`],
        ),
      );
      expect(sent).toContain(`assistant:${STREAMED_TEXT}`);
      expect(sent).toContain(`user:${INTERRUPT_MARKER}`);
      expect(sent).not.toContain("assistant:tool_use");
    } finally {
      harness.endReply();
      harness.dispose();
    }
  });

  it("keeps a completed call completed when input queued mid-turn is delivered after it", async () => {
    const harness = activeTurnHarness(
      "queued-after-quoting-call",
      "slow command",
      async function* () {
        yield { kind: "message_start", id: "fixture-after-delivery" };
        yield { kind: "text_delta", text: REPLY };
        yield { kind: "message_stop", stop_reason: "stop" };
      },
    );
    // A command that reads a transcript prints an earlier stop among its lines.
    const output = `---- 101 user <earlier question>\n---- 102 user ${INTERRUPT_MARKER}\n---- 103 user <next>`;
    const registry = await import("@/engine/tools/registry.ts");
    registry.register({
      schema: {
        name: SLOW_TOOL,
        description: "Print a transcript",
        inputSchema: { type: "object" },
      },
      run: async (call) => ({ tool_use_id: call.id, content: output }),
    });
    const renderedToolRows = (entries: DispatchLoopDeps["transcript"]): string =>
      renderSettledEntries(100, mapTranscriptEntries(entries), "compact")
        .map((line) => stripAnsi(line))
        .join("\n");
    try {
      await harness.run(PROMPT);
      await harness.settledWrites();

      expect(harness.userRows()).toEqual([PROMPT, ...QUEUED_TEXTS]);
      const toolRows = harness.rows().filter((row) => row.kind === "tool");
      expect(toolRows.map((row) => [row.id, row.text, row.isError ?? false])).toEqual([
        [`r_${SLOW_CALL_ID}`, output, false],
      ]);
      expect(renderedToolRows(toolRows)).not.toContain(INTERRUPTED_FEEDBACK);
      expect(renderedToolRows(toolRows)).toContain("<earlier question>");

      const loaded = await loadSessionForResume(harness.session.id, harness.root);
      const resumed = sessionRecordsToTranscript(loaded.records).filter(
        (row) => row.kind === "tool",
      );
      expect(renderedToolRows(resumed)).not.toContain(INTERRUPTED_FEEDBACK);
      expect(renderedToolRows(resumed)).toContain("<earlier question>");
    } finally {
      registry.unregister(SLOW_TOOL);
      harness.dispose();
    }
  });

  it("closes a call whose row had not opened when Esc landed: nothing keeps running and the next prompt is a turn", async () => {
    const harness = activeTurnHarness("esc-before-row", "slow command", async function* (call) {
      yield { kind: "message_start", id: `fixture-after-stop-${call}` };
      yield { kind: "text_delta", text: "fixture next answer" };
      yield { kind: "message_stop", stop_reason: "stop" };
    });
    // Runs for 30 s unless the turn's abort reaches it.
    let aborted = false;
    const registry = await import("@/engine/tools/registry.ts");
    registry.register({
      schema: {
        name: SLOW_TOOL,
        description: "Wait as a slow command",
        inputSchema: { type: "object" },
      },
      run: (call, ctx) =>
        new Promise((resolve) => {
          const timer = setTimeout(
            () => resolve({ tool_use_id: call.id, content: "finished" }),
            30_000,
          );
          const stop = () => {
            aborted = true;
            clearTimeout(timer);
            resolve({ tool_use_id: call.id, content: "stopped", is_error: true });
          };
          if (ctx.abortSignal?.aborted) stop();
          else ctx.abortSignal?.addEventListener("abort", stop, { once: true });
        }),
    });
    // The call's record is on its way to disk, so its row has not opened yet.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const appendSpy = spyOn(fsPromises, "appendFile");
    let held = false;
    appendSpy.mockImplementation(async (file, data) => {
      const payload = String(data);
      if (held || !payload.includes(`"id":"${SLOW_CALL_ID}"`)) {
        return appendFileSync(String(file), payload, "utf8");
      }
      held = true;
      entered.resolve();
      await release.promise;
      return appendFileSync(String(file), payload, "utf8");
    });
    try {
      const startedAt = Date.now();
      const pending = harness.run(PROMPT);
      await entered.promise;
      harness.pressEscape();
      release.resolve();
      await pending;
      await harness.settledWrites();

      // The command was stopped with the turn rather than left to run its 30 s.
      expect(aborted).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(activeToolsRef.current).toBe(0);
      const toolRows = harness.rows().filter((row) => row.kind === "tool");
      expect(toolRows.map((row) => [row.id, row.text, row.isError])).toEqual([
        [`r_${SLOW_CALL_ID}`, TOOL_INTERRUPT_MESSAGE, true],
      ]);
      // The call's row says it was interrupted; no second marker follows it.
      expect(harness.rows().filter((row) => row.kind === "system")).toEqual([]);
      expect(readingOrder(harness.session.messages)).toEqual([PROMPT, "tool_use", "tool_result"]);

      await harness.run("fixture next prompt");
      await harness.settledWrites();
      expect(harness.requestBodies).toHaveLength(2);
      expect(harness.rows().some((row) => row.text === "fixture next answer")).toBe(true);
    } finally {
      release.resolve();
      appendSpy.mockRestore();
      registry.unregister(SLOW_TOOL);
      harness.dispose();
    }
  });

  it("takes nothing queued during the final reply into the turn: it opens the next turn as plain text", async () => {
    const harness = activeTurnHarness(
      "reply-then-next-turn",
      "reply",
      async function* (call) {
        yield { kind: "message_start", id: `fixture-next-turn-${call}` };
        yield { kind: "text_delta", text: "fixture next answer" };
        yield { kind: "message_stop", stop_reason: "stop" };
      },
      "promote",
    );
    try {
      await harness.run(PROMPT);
      await harness.settledWrites();

      expect(harness.requestBodies).toHaveLength(2);
      expect(harness.requestBodies[0]).not.toContain(QUEUED_TEXTS[0]);
      const nextRequest = harness.requestBodies[1] ?? "";
      expect(nextRequest).not.toContain("Additional user messages arrived");
      // Each prompt its own block, the earlier one ending its line.
      expect(nextRequest).toContain(
        `{"role":"user","content":[{"type":"text","text":"${QUEUED_TEXTS[0]}\\n"},{"type":"text","text":"${QUEUED_TEXTS[1]}"`,
      );
      expect(getQueueMessages()).toEqual([]);
      expect(harness.userRows()).toEqual([PROMPT, ...QUEUED_TEXTS]);
    } finally {
      harness.dispose();
    }
  });
});

describe("post-turn promotion of a queued batch", () => {
  const BATCH = ["fixture queued one", "fixture queued two", "fixture queued three"];
  const BATCH_IDS = BATCH.map((_text, index) => `batch-${index}`);

  /** An error panel the harness opened, with the action its buttons run. */
  interface OpenedPanel {
    meta: ErrorMeta;
    act: (id: ErrorActionId) => void;
  }

  /**
   * A real turn runner, promotion, background wake, error panels and session writer;
   * the model only records what it read. The wake fires only when the test says so.
   */
  function promotionHarness(name: string, hooks: { promptHookGate?: PromptHookGate } = {}) {
    const root = mkdtempSync(join(tmpdir(), `${name}-`));
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    const originalRun = runSubmittedTurnRef.current;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    sessionTitleActions.setAttempted(true);
    const session = new Session(name, root);
    const guard = new TurnGuard();
    const deps = makeSessionDeps(session, guard);
    deps.agent.deps.session = session;
    deps.postTurnDrain = createPostTurnDrain(readFixtureScreening);
    const requests: ContentBlock[][] = [];
    /** Runs while the model reads its request, as input typed during a turn would. */
    let duringRequest = (): void => {};
    deps.agent.runTurn = async function* (blocks) {
      if (typeof blocks === "string") throw new Error("Expected content blocks");
      requests.push(blocks);
      duringRequest();
      yield { kind: "turn_start", turn: 1 };
    };
    const panels: OpenedPanel[] = [];
    const errorPanels = createErrorPanels({
      overlayStack: {
        open: (_name, props) => {
          const { meta, onAction } = props as { meta: ErrorMeta; onAction: OpenedPanel["act"] };
          panels.push({ meta, act: onAction });
        },
      },
    });
    deps.showDismissibleError = errorPanels.showDismissibleError;
    let pendingWake: (() => void) | null = null;
    let wakes = 0;
    const requestBackgroundResume = createRequestBackgroundResume({
      ...deps,
      getBgTasksOpen: () => false,
      autoResumeDispatch: createAutoClearDispatch({
        holdMs: 0,
        scheduler: (callback) => {
          wakes += 1;
          pendingWake = callback;
          return () => {};
        },
      }),
    });
    const run = createRunSubmittedTurn(deps, { handleSlash: () => false, requestBackgroundResume });
    runSubmittedTurnRef.current = run;
    const passThroughHook: PromptHookGate = async (_text, submit) => {
      await submit([]);
      return true;
    };
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session,
      currentConfig: () => DEFAULT_CONFIG,
      setTranscript: deps.setTranscript,
      showDismissibleError: deps.showDismissibleError,
      turnGuard: guard,
      handleSlash: () => false,
      runSubmittedTurn: run,
      requestBackgroundResume,
      promptHookGate: hooks.promptHookGate ?? passThroughHook,
    });
    const submitPrompt = createSubmitPrompt({
      turnGuard: guard,
      promptHookGate: passThroughHook,
      runSubmittedTurn: run,
      handleSlash: () => false,
      requestBackgroundResume,
      showDismissibleError: deps.showDismissibleError,
    });
    /** Submits a typed prompt, which queues the way the prompt queues it. */
    const submit = (text: string): Promise<void> =>
      submitPrompt({
        text,
        enqueue: () => queueEntries(session, [{ id: `typed-${text}`, text }]),
      });
    /** Submits a prompt a paired device sent, which queues the way remote input queues. */
    const submitRemote = (text: string): Promise<void> =>
      submitPrompt({
        text,
        enqueue: () => queueEntries(session, [{ id: `remote-${text}`, text }]),
        turnOptions: { isRemote: true },
      });
    return {
      root,
      session,
      guard,
      deps,
      run,
      promote,
      submit,
      submitRemote,
      requests,
      panels,
      wake: requestBackgroundResume,
      wakes: () => wakes,
      /** Fires the armed wake and resolves once its promotion has settled. */
      fireWake: async (): Promise<void> => {
        const wake = pendingWake;
        pendingWake = null;
        wake?.();
        await until(() => !guard.active);
      },
      queueDuringRequest: (request: number): void => {
        duringRequest = () => {
          if (requests.length === request) queueBatch(session);
        };
      },
      /** The model refuses its first request after the batch was queued during it. */
      failFirstRequestAfterQueueing: (): void => {
        duringRequest = () => {
          if (requests.length !== 1) return;
          queueBatch(session);
          throw new Error("fixture refusal of the first request");
        };
      },
      settledWrites: () => enqueueWrite(sessionPathForCwd(root, session.id), async () => {}),
      dispose: (): void => {
        runSubmittedTurnRef.current = originalRun;
        queueActions.clear();
        sessionTitleActions.setAttempted(false);
        if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
        removeScratch(root);
      },
    };
  }

  async function until(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (condition()) return;
      await Bun.sleep(5);
    }
    throw new Error("the condition never held");
  }

  /** Queues entries the way the prompt does: a queue entry and its durable queued record. */
  function queueEntries(session: Session, entries: readonly { id: string; text: string }[]): void {
    for (const { id, text } of entries) {
      queueActions.push({ id, text, expanded: text });
      void appendRecord(session, {
        type: "injection_queued",
        ts: "2026-01-01T00:00:00Z",
        source: "user",
        text,
        queueId: id,
      });
    }
  }

  function queueBatch(session: Session): void {
    queueEntries(
      session,
      BATCH.map((text, index) => ({ id: BATCH_IDS[index] ?? text, text })),
    );
  }

  function carriesBatchDelivery(payload: string): boolean {
    return payload
      .split("\n")
      .some((line) => line.startsWith('{"type":"user"') && line.includes(BATCH[0] ?? ""));
  }

  /** Runs `duringWrite` with the payload while the batch's delivery records are being written. */
  function interceptDeliveryWrite(duringWrite: (payload: string) => void) {
    const appendSpy = spyOn(fsPromises, "appendFile");
    let attempts = 0;
    appendSpy.mockImplementation(async (file, data) => {
      const payload = String(data);
      if (carriesBatchDelivery(payload)) {
        attempts += 1;
        duringWrite(payload);
      }
      appendFileSync(String(file), payload, "utf8");
    });
    return { attempts: () => attempts, restore: () => appendSpy.mockRestore() };
  }

  const failWrite = (): never => {
    throw Object.assign(new Error("EACCES: permission denied, open 'fixture.jsonl'"), {
      code: "EACCES",
    });
  };

  async function deliveredIds(harness: ReturnType<typeof promotionHarness>) {
    await harness.settledWrites();
    const loaded = await loadSessionForResume(harness.session.id, harness.root);
    return loaded.records.flatMap((record) =>
      record.type === "user_message" && record.queueId ? [record.queueId] : [],
    );
  }

  it("refuses a batch an entry left during its write and promotes what is still queued", async () => {
    const harness = promotionHarness("promotion-taken-back");
    const write = interceptDeliveryWrite(() => queueActions.removeById("batch-1"));
    try {
      queueBatch(harness.session);
      const generation = harness.guard.generation;
      expect(await harness.promote(createPostTurnDrain(readFixtureScreening)())).toBe(false);
      write.restore();

      expect(write.attempts()).toBe(1);
      expect(harness.requests).toEqual([]);
      expect(harness.guard.generation).toBe(generation);
      expect(harness.guard.active).toBe(false);
      expect(getQueueMessages().map((entry) => entry.id)).toEqual(["batch-0", "batch-2"]);
      expect(await deliveredIds(harness)).toEqual([]);
      expect(harness.wakes()).toBe(1);

      await harness.fireWake();
      expect(harness.requests).toEqual([
        sentTogether(["fixture queued one", "fixture queued three"]),
      ]);
      expect(getQueueMessages()).toEqual([]);
      expect(await deliveredIds(harness)).toEqual(["batch-0", "batch-2"]);
    } finally {
      write.restore();
      harness.dispose();
    }
  });

  it("reports a delivery write that keeps failing after a turn, without retrying", async () => {
    const harness = promotionHarness("promotion-write-failure");
    const write = interceptDeliveryWrite(failWrite);
    try {
      harness.queueDuringRequest(1);
      await harness.run("fixture prompt");
      write.restore();

      expect(harness.requests).toHaveLength(1);
      expect(harness.panels.map(({ meta }) => [meta.title, meta.actions])).toEqual([
        ["Queued input was not sent", [{ id: "cancel", label: "Dismiss" }]],
      ]);
      expect(harness.panels[0]?.meta.summary).toContain("permission denied");
      expect(harness.panels[0]?.meta.rawDetail).toStartWith("EACCES");
      expect(write.attempts()).toBe(1);
      expect(harness.wakes()).toBe(0);
      expect(harness.guard.active).toBe(false);
      expect(getQueueMessages().map((entry) => entry.id)).toEqual(BATCH_IDS);
      expect(await deliveredIds(harness)).toEqual([]);
    } finally {
      write.restore();
      harness.dispose();
    }
  });

  it("reports a delivery write that keeps failing on a background wake", async () => {
    const harness = promotionHarness("background-promotion-write-failure");
    const write = interceptDeliveryWrite(failWrite);
    try {
      queueBatch(harness.session);
      harness.wake();
      await harness.fireWake();
      write.restore();

      expect(harness.panels.map(({ meta }) => meta.title)).toEqual(["Queued input was not sent"]);
      expect([write.attempts(), harness.wakes()]).toEqual([1, 1]);
      expect(harness.requests).toEqual([]);
      expect(getQueueMessages().map((entry) => entry.id)).toEqual(BATCH_IDS);
      expect(await deliveredIds(harness)).toEqual([]);
    } finally {
      write.restore();
      harness.dispose();
    }
  });

  it("dismisses unsent queued input without revoking the failed turn before it", async () => {
    const harness = promotionHarness("promotion-after-failed-turn");
    const write = interceptDeliveryWrite(failWrite);
    const failedPrompts = () =>
      harness.session.records.flatMap((record) =>
        record.type === "user_message" && !record.queueId ? [record.content] : [],
      );
    try {
      harness.failFirstRequestAfterQueueing();
      await harness.run("fixture prompt the model refused");
      write.restore();
      expect(failedPrompts()).toEqual(["fixture prompt the model refused"]);
      expect(harness.session.records.filter((record) => record.type === "api_error")).toHaveLength(
        1,
      );
      expect(harness.panels).toHaveLength(1);
      const [unsentPanel] = harness.panels;
      expect(unsentPanel?.meta.title).toBe("Queued input was not sent");

      unsentPanel?.act("cancel");
      expect(failedPrompts()).toEqual(["fixture prompt the model refused"]);
      expect(getQueueMessages().map((entry) => entry.id)).toEqual(BATCH_IDS);
    } finally {
      write.restore();
      harness.dispose();
    }
  });

  it("runs a prompt typed with the session idle at once, and the input still queued goes after it as one batch", async () => {
    const harness = promotionHarness("typed-ahead-of-queued-input");
    const write = interceptDeliveryWrite(failWrite);
    try {
      harness.queueDuringRequest(1);
      await harness.run("fixture prompt");
      write.restore();
      harness.panels[0]?.act("cancel");

      await harness.submit("fixture typed afterwards");

      expect(harness.requests).toEqual([
        [{ type: "text", text: "fixture prompt" }],
        [{ type: "text", text: "fixture typed afterwards" }],
        sentTogether(BATCH),
      ]);
      expect(getQueueMessages()).toEqual([]);
      expect(await deliveredIds(harness)).toEqual(BATCH_IDS);
    } finally {
      write.restore();
      harness.dispose();
    }
  });

  it("queues a paired device's prompt behind input still waiting, and sends them together", async () => {
    const harness = promotionHarness("remote-behind-queued-input");
    const write = interceptDeliveryWrite(failWrite);
    try {
      harness.queueDuringRequest(1);
      await harness.run("fixture prompt");
      write.restore();
      harness.panels[0]?.act("cancel");

      await harness.submitRemote("fixture from the phone");
      expect(harness.requests).toHaveLength(1);
      expect(getQueueMessages().map((entry) => entry.expanded)).toEqual([
        ...BATCH,
        "fixture from the phone",
      ]);
      await harness.fireWake();

      expect(harness.requests.at(-1)).toEqual(sentTogether([...BATCH, "fixture from the phone"]));
      expect(getQueueMessages()).toEqual([]);
    } finally {
      write.restore();
      harness.dispose();
    }
  });

  /** Hooks that block the batch's second prompt and give every other one its own context. */
  const blockSecondPrompt: PromptHookGate = async (text, submit) => {
    if (text === BATCH[1]) return false;
    await submit([`context for ${text}`]);
    return true;
  };

  it("sends the prompts their hooks pass in one request with their context and withdraws the blocked one in the same write", async () => {
    const harness = promotionHarness("promotion-hook-blocks-one", {
      promptHookGate: blockSecondPrompt,
    });
    const deliveryWrites: string[] = [];
    const write = interceptDeliveryWrite((payload) => deliveryWrites.push(payload));
    try {
      queueBatch(harness.session);
      expect(await harness.promote(createPostTurnDrain(readFixtureScreening)())).toBe(true);
      write.restore();

      const passing = (_entry: string, index: number): boolean => index !== 1;
      expect(harness.requests).toEqual([
        BATCH.filter(passing).flatMap((text, index, sent) => [
          { type: "text", text: index < sent.length - 1 ? `${text}\n` : text },
          promptSubmitContextBlock([`context for ${text}`]),
        ]),
      ]);
      expect(getQueueMessages()).toEqual([]);
      expect(deliveryWrites).toHaveLength(1);
      expect(deliveryWrites[0]).toContain(`"${BATCH_IDS[1]}"`);
      // A retry of a failed reply finds the batch, not the withdrawal, as the last input.
      expect(unansweredUserSubmissionId(harness.session)).toBeString();
      expect(await deliveredIds(harness)).toEqual(BATCH_IDS.filter(passing));
    } finally {
      write.restore();
      harness.dispose();
    }
  });

  it("withdraws a batch whose hooks block every prompt and sends nothing", async () => {
    const harness = promotionHarness("promotion-hook-blocks-all", {
      promptHookGate: async () => false,
    });
    try {
      queueBatch(harness.session);
      expect(await harness.promote(createPostTurnDrain(readFixtureScreening)())).toBe(true);

      expect(harness.requests).toEqual([]);
      expect(harness.guard.active).toBe(false);
      expect(getQueueMessages()).toEqual([]);
      expect(await deliveredIds(harness)).toEqual([]);
      const loaded = await loadSessionForResume(harness.session.id, harness.root);
      expect(
        loaded.records.flatMap((record) =>
          record.type === "injection_dequeued" && record.queueId ? [record.queueId] : [],
        ),
      ).toEqual(BATCH_IDS);
    } finally {
      harness.dispose();
    }
  });
});

describe("runSubmittedTurn ending an accepted turn", () => {
  const SETUP_FAILURE = "fixture setup failure after acceptance";

  /** A real turn runner and session writer whose turn setup throws once, after acceptance. */
  function setupFailureHarness(name: string) {
    const root = mkdtempSync(join(tmpdir(), `${name}-`));
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    sessionTitleActions.setAttempted(true);
    const session = new Session(name, root);
    const guard = new TurnGuard();
    const deps = makeSessionDeps(session, guard);
    deps.postTurnDrain = createPostTurnDrain(readFixtureScreening);
    const requests: (string | ContentBlock[])[] = [];
    deps.agent.runTurn = async function* (blocks) {
      requests.push(blocks);
      yield { kind: "turn_start", turn: 1 };
    };
    let failuresLeft = 1;
    deps.turnLifecycle.beginTurn = () => {
      if (failuresLeft === 0) return;
      failuresLeft -= 1;
      throw new Error(SETUP_FAILURE);
    };
    const run = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });
    const dispose = (): void => {
      queueActions.clear();
      sessionTitleActions.setAttempted(false);
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
      removeScratch(root);
    };
    return { guard, run, requests, dispose };
  }

  it("releases the turn when its setup throws after acceptance, so the next prompt runs without Esc", async () => {
    const harness = setupFailureHarness("accepted-setup-failure");
    try {
      await expect(harness.run("fixture accepted prompt")).rejects.toThrow(SETUP_FAILURE);
      expect(harness.guard.active).toBe(false);

      await harness.run("fixture next prompt");
      expect(harness.requests).toEqual([[{ type: "text", text: "fixture next prompt" }]]);
    } finally {
      harness.dispose();
    }
  });

  it("promotes input queued behind a turn whose setup threw after acceptance", async () => {
    const harness = setupFailureHarness("accepted-setup-failure-queued");
    try {
      const waiting = "fixture waiting prompt";
      queueActions.push({ id: "waiting", text: waiting, expanded: waiting });
      await expect(harness.run("fixture accepted prompt")).rejects.toThrow(SETUP_FAILURE);

      expect(harness.requests).toEqual([[{ type: "text", text: waiting }]]);
      expect(getQueueMessages()).toEqual([]);
      expect(harness.guard.active).toBe(false);
    } finally {
      harness.dispose();
    }
  });
});

describe("runSubmittedTurn guard enforcement (D1)", () => {
  it("dispatches nothing when the guard is already claimed (running)", async () => {
    const turnGuard = new TurnGuard();
    turnGuard.begin(); // simulate a turn already in flight
    let flushed = false;
    const deps = makeDeps(turnGuard, async () => {
      flushed = true;
    });
    const runSubmittedTurn = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });

    await runSubmittedTurn("hello");

    // Never got past the guard check — no side effect ran, and the guard state
    // (owned by the other turn) is untouched.
    expect(flushed).toBe(false);
    expect(turnGuard.active).toBe(true);
  });

  it("proceeds past the guard check when idle (claim succeeds)", async () => {
    const turnGuard = new TurnGuard();
    let flushed = false;
    const stop = new Error("fixture stops before acceptance");
    const deps = makeDeps(turnGuard, async () => {
      flushed = true;
      throw stop;
    });
    const runSubmittedTurn = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });

    await expect(runSubmittedTurn("")).rejects.toBe(stop);

    expect(flushed).toBe(true);
  });

  it.skipIf(process.platform !== "darwin")(
    "grants localWindowTurn on a Computer Use task-completion auto-turn, never on remote or scheduled resumes",
    async () => {
      const runtime = getRuntimeKind();
      const terminal = mountPermissionPrompt(() => {});
      const stop = new Error("fixture stops before acceptance");
      const observed: Array<string | undefined> = [];
      const runProbe = async (
        deps: ReturnType<typeof makeDeps>,
        text: string,
        opts?: Parameters<ReturnType<typeof createRunSubmittedTurn>>[1],
      ) => {
        const runSubmittedTurn = createRunSubmittedTurn(deps, {
          handleSlash: () => false,
          requestBackgroundResume: () => {},
        });
        await expect(runSubmittedTurn(text, opts)).rejects.toBe(stop);
      };
      const makeProbeDeps = () =>
        makeDeps(new TurnGuard(), async () => {
          observed.push(localWindowTurn.getStore()?.sessionId);
          throw stop;
        });
      const sessionId = makeProbeDeps().session.id;
      try {
        setRuntimeKind("interactive");
        enableComputerUse(sessionId);
        const activation = computerUseSignal(sessionId);
        if (!activation) throw new Error("Missing activation");
        const call = {
          id: crypto.randomUUID(),
          name: "ComputerUse",
          input: { action: "run", goal: "Check screen" },
        };
        bindWindowCall(call, { sessionId, activation, rule: async () => null });
        const done = Promise.withResolvers<backgroundTasks.BackgroundTask>();
        const unsubscribe = backgroundTasks.subscribeCompletion((task) => {
          if (task.parentToolCallId === call.id) done.resolve(task);
        });
        await localWindowTurn.run({ sessionId, record() {} }, () =>
          manageWindow(
            call,
            {
              sessionId,
              cwd: "/fixture",
              provider: "codex",
              model: "fixture",
              permissionMode: "default",
              effort: null,
            },
            {
              async routes() {
                return {
                  engine: "realtime",
                  executor: { route: { provider: "codex", model: "sd-fast" }, validate() {} },
                };
              },
              async native() {
                return { acted: true };
              },
              async request() {
                return "";
              },
              async realtime() {
                return "completed";
              },
            },
          ),
        );
        const task = await done.promise;
        unsubscribe();
        backgroundTasks.removeTask(task.id);

        // Local resume with only the Computer Use notification grants localWindowTurn.
        await runProbe(makeProbeDeps(), "");
        // Remote resume and suppressUserTranscript stay blocked.
        await runProbe(makeProbeDeps(), "", { isRemote: true });
        await runProbe(makeProbeDeps(), "", { suppressUserTranscript: true });
        // A pending injection also blocks localWindowTurn.
        const withInjection = makeProbeDeps();
        withInjection.agent.injections.peek = () => ["extra"];
        await runProbe(withInjection, "");

        expect(observed).toEqual([sessionId, undefined, undefined, undefined]);
      } finally {
        terminal.unmount();
        disableComputerUse(sessionId);
        emitQueue.cancel((item) => item.sessionId === sessionId, "clear");
        setRuntimeKind(runtime);
      }
    },
  );
});

describe("runSubmittedTurn when the user declines one call of a response", () => {
  const CALL_IDS = ["fixture-first", "fixture-second"];

  it("closes every call of the response with the decline, live, in its records and after a resume", async () => {
    registerAllBuiltins();
    const root = mkdtempSync(join(tmpdir(), "declined-batch-"));
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const provider = providers.get("anthropic");
    const session = new Session("declined-batch", root);
    const guard = new TurnGuard();
    const deps = makeSessionDeps(session, guard);
    deps.transcriptBatch = makeMacrotaskBatch();
    deps.agent = new Agent({
      broker: deps.broker,
      session,
      config: { ...DEFAULT_CONFIG, memoryRecall: false },
    });
    deps.agentBlockText = (_name, _id, input) => JSON.stringify(input);
    let rows: DispatchLoopDeps["transcript"] = [];
    deps.setTranscript = (update) => {
      rows = typeof update === "function" ? update([...rows]) : update;
    };
    let requests = 0;
    providers.register({
      ...provider,
      startStreamAttempt: () => {
        requests += 1;
        return {
          events: (async function* (): AsyncGenerator<ProviderEvent> {
            yield { kind: "message_start", id: "fixture-response" };
            for (const [index, id] of CALL_IDS.entries()) {
              const file = join(root, `fixture-${index}.txt`);
              yield {
                kind: "tool_call_complete",
                id,
                name: "Bash",
                input: { command: `touch ${JSON.stringify(file)}` },
              };
            }
            yield { kind: "message_stop", stop_reason: "tool_calls" };
          })(),
          abort: () => {},
        };
      },
    });
    sessionTitleActions.setAttempted(true);
    let rowsAtPrompt: DispatchLoopDeps["transcript"] = [];
    const stopAnswering = subscribePermission((queue) => {
      const pending = queue[0];
      if (pending === undefined) return;
      deps.transcriptBatch.flushNow();
      rowsAtPrompt = rows;
      answerPermission(pending.id, { decision: "deny", updates: [] });
    });
    const run = createRunSubmittedTurn(deps, {
      handleSlash: () => false,
      requestBackgroundResume: () => {},
    });
    try {
      await run("fixture prompt");
      await enqueueWrite(sessionPathForCwd(root, session.id), async () => {});

      expect(requests).toBe(1);
      // Both rows show while the first call's prompt is open, in call order.
      expect(rowsAtPrompt.filter((row) => row.kind === "tool").map((row) => row.id)).toEqual(
        CALL_IDS.map((id) => `t_${id}`),
      );
      const closed = rows
        .filter((row) => row.kind === "tool")
        .map((row) => [row.id, row.text, row.isError]);
      expect(closed).toEqual(CALL_IDS.map((id) => [`r_${id}`, USER_REJECTED_TOOL_RESULT, true]));
      expect(
        session.records.flatMap((record) =>
          record.type === "tool_call" || record.type === "tool_result"
            ? [[record.type, record.call_id]]
            : [],
        ),
      ).toEqual(
        CALL_IDS.flatMap((id) => [
          ["tool_call", id],
          ["tool_result", id],
        ]),
      );

      const loaded = await loadSessionForResume(session.id, root);
      const resumed = sessionRecordsToTranscript(loaded.tailRecords)
        .filter((row) => row.kind === "tool")
        .map((row) => [row.id, row.text, row.isError]);
      expect(resumed).toEqual(closed);
      const drawn = renderSettledEntries(
        100,
        mapTranscriptEntries(sessionRecordsToTranscript(loaded.tailRecords)),
        "compact",
      ).map((line) => stripAnsi(line).trimEnd());
      expect(drawn.filter((line) => line.includes(INTERRUPTED_FEEDBACK))).toHaveLength(2);
      expect(
        sessionRecordsToMessages(loaded.records).flatMap((message) =>
          message.content.flatMap((block) =>
            block.type === "tool_result" ? [[block.tool_use_id, block.content]] : [],
          ),
        ),
      ).toEqual(CALL_IDS.map((id) => [id, USER_REJECTED_TOOL_RESULT]));
    } finally {
      stopAnswering();
      clearPermissionQueue();
      providers.register(provider);
      sessionTitleActions.setAttempted(false);
      queueActions.clear();
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
      removeScratch(root);
    }
  });
});

describe("the completion line of a turn", () => {
  it("closes a turn whose rows already settled, as when a rejected call ended it", () => {
    expect(turnEndsWithCompletionLine({ unflushedText: "", showedOutput: true })).toBe(true);
  });

  it("closes a turn whose last words are still streaming", () => {
    expect(turnEndsWithCompletionLine({ unflushedText: "<reply>", showedOutput: false })).toBe(
      true,
    );
  });

  it("leaves a turn that showed nothing without one", () => {
    expect(turnEndsWithCompletionLine({ unflushedText: " ", showedOutput: false })).toBe(false);
  });
});
