import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeSessionSignIns,
  extraSignInSessionCounts,
  openSessionSignInId,
  openSessionSignIns,
  sessionSignInIds,
} from "@/engine/accounts/session-sign-in.ts";
import type { Agent } from "@/engine/queue/index.ts";
import type { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { createClearTranscript } from "@/engine/session/clear-transcript.ts";
import { Session } from "@/engine/session/index.ts";
import * as registry from "@/engine/session/registry.ts";
import { getActivePasteStore, setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";

/**
 * The clear takes its store factory as a dependency, so the test supplies one
 * rather than reaching for the concrete store the outer layer owns.
 */
function createPasteStore(): PasteStore {
  const held = new Map<number, { id: number; type: "text" | "image"; content: string }>();
  let nextId = 1;
  return {
    add(item) {
      const id = nextId++;
      held.set(id, { id, type: item.type, content: item.content });
      return { id, placeholder: `[Image #${id}]` };
    },
    get: (id) => held.get(id),
    list: () => [...held.values()],
    clear: () => held.clear(),
  };
}

let base: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "clear-paste-store-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  setActivePasteStore(null);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

function clearer(options?: { skillAbortRef?: { current: AbortController | null } }) {
  const session = new Session("clear-paste-session", base);
  const pasteStoreRef = { current: createPasteStore() };
  const skillAbortRef = options?.skillAbortRef ?? { current: null };
  setActivePasteStore(pasteStoreRef.current);

  const noop = (): void => {};
  const clearTranscript = createClearTranscript({
    session,
    broker: {
      read: () => ({
        provider: "codex",
        model: "gpt-6.1-terra",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      }),
    } as unknown as BrokerHandle,
    agent: {
      cancel: noop,
      resetMicrocompactState: noop,
      resetSessionScopedPermissions: noop,
      rebindSessionIdentity: noop,
    } as unknown as Agent,
    sessionTitle: { reset: noop } as never,
    createPasteStore,
    setTranscript: noop,
    setStreamingId: noop,
    setStreamingText: noop,
    setStreamingThinking: noop,
    setStreamingCommittedLen: noop,
    setBusy: noop,
    setProgressStartedAt: noop,
    setProgressInputTokens: noop,
    setLiveOutputTokens: noop,
    setMainLastContext: noop,
    dispatch: noop,
    transcriptBatch: { flushNow: noop },
    resetRenderSurface: noop,
    runSessionFinalizers: noop,
    abortAllForkControllers: noop,
    runningRef: { current: false },
    turnGuard: { abort: noop } as unknown as TurnGuard,
    skillAbortRef,
    currentAgentCallIdRef: { current: null },
    generatorActiveRef: { current: false },
    compactTerminalRef: { current: false },
    pasteStoreRef,
  });
  return { clearTranscript, pasteStoreRef, skillAbortRef, session };
}

const selected = { anthropic: "x2", codex: "x1" };

function claimCurrent(session: Session): void {
  const claim = registry.claimSession({
    sessionId: session.id,
    cwd: base,
    client: "terminal",
    clientName: "fixture",
  });
  expect(claim.claimed).toBe(true);
  session.signIns = selected;
  openSessionSignIns(session.id, selected);
}

test("clear repeatedly transfers a claimed session's selections without losing or duplicating counts", () => {
  const { session, clearTranscript } = clearer();
  claimCurrent(session);
  const other = new Session("other", base);
  claimCurrent(other);
  const untouched = registry.liveSessionEntry(other.id);
  try {
    for (let i = 0; i < 2; i++) {
      const previous = session.id;
      session.cwd = join(base, "worktree");
      clearTranscript();
      expect(session.id).not.toBe(previous);
      expect(session.pendingMeta?.signIns).toEqual(selected);
      expect(openSessionSignInId(session.id, "anthropic")).toBe("x2");
      expect(sessionSignInIds({ sessionId: `${session.id}/agent` })).toEqual(selected);
      expect(openSessionSignInId(previous, "anthropic")).toBeNull();
      expect(registry.liveSessionEntry(previous)).toBeNull();
      expect(registry.liveSessionEntry(session.id)).toMatchObject({
        client: "terminal",
        clientName: "fixture",
        cwd: base,
        signIns: selected,
      });
      expect(registry.liveSessionEntry(other.id)).toEqual(untouched);
      expect(extraSignInSessionCounts("anthropic").get("x2")).toBe(2);
    }
  } finally {
    for (const id of [other.id, session.id]) {
      closeSessionSignIns(id);
      registry.releaseSession(id);
    }
  }
});

test("clear leaves the original selection and conversation intact if the next claim fails", () => {
  const { session, clearTranscript } = clearer();
  claimCurrent(session);
  const previous = session.id;
  session.pushRecord({ type: "user_message", ts: "2026-01-01T00:00:00Z", content: "keep" });
  const claim = spyOn(registry, "claimSession").mockImplementation(() => {
    throw new Error("cannot reserve session");
  });
  try {
    expect(clearTranscript).toThrow("cannot reserve session");
    expect(session.id).toBe(previous);
    expect(session.records).toHaveLength(1);
    expect(openSessionSignInId(previous, "anthropic")).toBe("x2");
    expect(registry.liveSessionEntry(previous)?.signIns).toEqual(selected);
  } finally {
    claim.mockRestore();
    closeSessionSignIns(previous);
    registry.releaseSession(previous);
  }
});

test("clear makes no claim for a session held by another process", async () => {
  const { session, clearTranscript } = clearer();
  const previous = session.id;
  const holder = Bun.spawn(
    [process.execPath, join(import.meta.dir, "session-holder-fixture.ts"), previous],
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
    const untouched = registry.liveSessionEntry(previous);
    expect(untouched?.pid).toBe(holder.pid);
    session.signIns = selected;
    openSessionSignIns(previous, selected);
    clearTranscript();
    expect(registry.liveSessionEntry(previous)).toEqual(untouched);
    expect(registry.liveSessionEntry(session.id)).toBeNull();
    expect(sessionSignInIds({ sessionId: session.id })).toEqual(selected);
  } finally {
    holder.stdin.end();
    await holder.exited;
    closeSessionSignIns(previous);
    closeSessionSignIns(session.id);
  }
});

describe("the paste store a cleared session holds", () => {
  test("is the one the turn will expand against, not the one left behind", () => {
    const { clearTranscript, pasteStoreRef, session } = clearer();

    clearTranscript();
    expect(registry.liveSessionEntry(session.id)).toBeNull();

    // Whoever holds an image reaches the store through the registry while the
    // turn expands against the ref; two different stores means every reference
    // minted after the clear resolves to nothing.
    expect(getActivePasteStore()).toBe(pasteStoreRef.current);
  });

  test("resolves a reference minted after the clear back to its image", () => {
    const { clearTranscript, pasteStoreRef } = clearer();

    clearTranscript();

    const held = getActivePasteStore();
    if (held === null) throw new Error("no active paste store after clear");
    const { id } = held.add({ type: "image", content: "AAAA", mediaType: "image/png" });
    expect(pasteStoreRef.current.get(id)?.content).toBe("AAAA");
  });

  test("aborts any live skill fork when clear is called", () => {
    const liveController = new AbortController();
    const skillAbortRef = { current: liveController };
    const { clearTranscript } = clearer({ skillAbortRef });

    expect(liveController.signal.aborted).toBe(false);
    clearTranscript();
    expect(liveController.signal.aborted).toBe(true);
    expect(skillAbortRef.current).toBeNull();
  });
});
