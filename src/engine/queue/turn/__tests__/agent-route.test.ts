import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { lineToRecords } from "@/engine/session/record/reader.ts";
import type { ToolResultRecord } from "@/engine/session/record/schema.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { Session, SessionChain } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { makeTuiTurnObserver } from "../tui-observer.ts";
import { makeTuiObserverDeps } from "./tui-observer-deps.ts";

const broker: BrokerHandle = {
  read: () => ({
    provider: "anthropic",
    model: "parent",
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: () => {},
};

const route = { provider: "codex", model: "worker" } as const;
const call = { id: "worker-call", name: "Agent" };

function roundTrip(result: ToolResultRecord) {
  const text = serializeRecord(result, new SessionChain(), { sessionId: "fixture", cwd: tmpdir() });
  const restored = lineToRecords(text).find((record) => record.type === "tool_result");
  return { text, restored };
}

describe("agent identity in the turn observer", () => {
  test("the final fork route survives completion and replay without entering the tool result", async () => {
    const session = new Session(crypto.randomUUID(), tmpdir());
    let entries: readonly TranscriptEntry[] = [];
    const deps = makeTuiObserverDeps(
      { session, broker, turnState: broker.read() },
      {
        getTranscriptEntries: () => entries,
        setTranscript: (write) => {
          entries = typeof write === "function" ? write(entries) : write;
        },
      },
    );
    const { observer } = makeTuiTurnObserver(deps);
    await observer.tool_dispatch_start?.({ kind: "tool_dispatch_start", ...call, input: {} });
    const start = {
      kind: "fork_start",
      forkId: "worker-id",
      name: "worker",
      parentToolCallId: call.id,
    } as const;
    await observer.fork_start?.({ ...start, provider: "xai", model: "first", signInId: null });
    expect(entries[0]?.agentSignInId).toBeNull();
    await observer.fork_start?.({ ...start, ...route, signInId: "x7" });
    expect(deps.agentModelByCallIdRef.current.get(call.id)).toEqual({ ...route, signInId: "x7" });
    await observer.tool_dispatch_complete?.({
      kind: "tool_dispatch_complete",
      ...call,
      content: "answer",
      isError: false,
    });
    expect(entries[0]).toMatchObject({
      id: `r_${call.id}`,
      agentRoute: route,
      agentProvider: route.provider,
      agentSignInId: "x7",
    });
    const result = session.records.find((record) => record.type === "tool_result");
    if (!result) throw new Error("expected a recorded tool result");
    const { text, restored } = roundTrip(result);
    expect(restored).toMatchObject({
      agentRoute: route,
      agentModel: route.model,
      agentSignInId: "x7",
    });
    const parsed: unknown = JSON.parse(text);
    expect(parsed).toMatchObject({
      _os: { agentProvider: "codex", agentSignInId: "x7" },
      message: { content: [{ type: "tool_result", tool_use_id: call.id, content: "answer" }] },
      toolUseResult: "answer",
    });
    const messages = JSON.stringify(sessionRecordsToMessages(session.records));
    expect(messages).toContain("answer");
    expect(messages).not.toContain("x7");
  });

  test("a standard sign-in stays distinct from missing or malformed identity", () => {
    const result = {
      type: "tool_result",
      ts: "2026-01-01T00:00:00Z",
      call_id: call.id,
      result: "answer",
      is_error: false,
    } as const;
    expect(
      roundTrip({ ...result, agentRoute: route, agentSignInId: null }).restored?.agentSignInId,
    ).toBeNull();
    const legacy = roundTrip({ ...result, agentModel: route.model }).restored;
    expect(legacy?.agentModel).toBe(route.model);
    expect(legacy?.agentRoute).toBeUndefined();
    expect(legacy?.agentSignInId).toBeUndefined();
    const malformed = roundTrip({ ...result, agentRoute: route, agentSignInId: "not-an-id" });
    expect(malformed.text).not.toContain("not-an-id");
    expect(malformed.restored?.agentSignInId).toBeUndefined();
  });
});
