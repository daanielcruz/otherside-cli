import { afterEach, describe, expect, it } from "bun:test";
import { config as codexConfig } from "@/engine/providers/codex/config.ts";
import {
  clearSessionState,
  getSessionState,
  setTurnState,
  snapshotForTest,
} from "@/engine/providers/codex/transport/state.ts";
import {
  getSocketPoolForTest,
  type ReusableSocket,
} from "@/engine/providers/codex/transport/ws-socket-pool.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const createdSessions: string[] = [];

function seedCodexSession(): {
  sessionId: string;
  socketKey: string;
  socket: ReusableSocket;
  baseCtx: RequestContext;
} {
  const sessionId = `codex-compact-guard-${crypto.randomUUID()}`;
  createdSessions.push(sessionId);
  const state = getSessionState(sessionId);
  expect(state.windowGeneration).toBe(0);
  setTurnState(sessionId, "turn-1", "sticky-turn-token");
  const socketKey = `${sessionId}::main`;
  const socket = {
    lastRequest: { input: ["msg"] },
    lastResponse: { responseId: "resp-1", itemsAdded: [] },
  } as unknown as ReusableSocket;
  getSocketPoolForTest().set(socketKey, socket);
  const baseCtx: RequestContext = {
    provider: "codex",
    model: "gpt-6.3-astra",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: "/tmp/codex-compact-guard",
  };
  return { sessionId, socketKey, socket, baseCtx };
}

afterEach(() => {
  const pool = getSocketPoolForTest();
  for (const sessionId of createdSessions.splice(0)) {
    clearSessionState(sessionId);
    pool.delete(`${sessionId}::main`);
  }
});

describe("codex onCompactionSucceeded subagent guard", () => {
  const subagentCases: Array<{ label: string; override: Partial<RequestContext> }> = [
    { label: "subagentLabel", override: { subagentLabel: "review" } },
    { label: "agentOwnerId", override: { agentOwnerId: "fork-owner-1" } },
    { label: "isForkChild", override: { isForkChild: true } },
  ];

  for (const testCase of subagentCases) {
    it(`is a no-op when ${testCase.label} is set`, () => {
      const { sessionId, socket, baseCtx } = seedCodexSession();
      codexConfig.onCompactionSucceeded?.({ ...baseCtx, ...testCase.override });

      const snapshot = snapshotForTest(sessionId);
      expect(snapshot?.windowGeneration).toBe(0);
      expect(snapshot?.turnState?.value).toBe("sticky-turn-token");
      expect(socket.lastRequest).toEqual({ input: ["msg"] });
      expect(socket.lastResponse).toEqual({ responseId: "resp-1", itemsAdded: [] });
    });
  }

  it("advances window generation and clears main socket continuation for main contexts", () => {
    const { sessionId, socket, baseCtx } = seedCodexSession();
    codexConfig.onCompactionSucceeded?.(baseCtx);

    const snapshot = snapshotForTest(sessionId);
    expect(snapshot?.windowGeneration).toBe(1);
    expect(snapshot?.turnState).toBeUndefined();
    expect(socket.lastRequest).toBeNull();
    expect(socket.lastResponse).toBeNull();
  });
});
