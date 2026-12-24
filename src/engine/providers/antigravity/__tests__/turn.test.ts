import { describe, expect, it } from "bun:test";
import {
  codeAssistSessionId,
  lastExecutionId,
  lastStepIndex,
  noteRefusedAttempt,
  priorModelRequests,
  turnIds,
  withRefusedAttemptSteps,
} from "@/engine/providers/antigravity/turn.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe("turnIds", () => {
  it("derives a distinct trajectory pair per thread while naming the root cascade", () => {
    const main = turnIds("session-a");
    const fork = turnIds("session-a", "fork-1");
    const sibling = turnIds("session-a", "fork-2");
    expect(fork.conversationId).not.toBe(main.conversationId);
    expect(fork.trajectoryId).not.toBe(main.trajectoryId);
    expect(fork.conversationId).not.toBe(sibling.conversationId);
    expect(main.rootConversationId).toBe(main.conversationId);
    expect(fork.rootConversationId).toBe(main.conversationId);
    expect(sibling.rootConversationId).toBe(main.conversationId);
    expect(
      codeAssistSessionId({ ...main, conversationId: "00000000-0000-4000-8000-000000000000" }),
    ).toBe("-2808183498762299307");
    expect(
      codeAssistSessionId({ ...main, conversationId: "11111111-1111-4111-8111-111111111111" }),
    ).toBe("1007945544646879523");
  });

  it("derives version-4 ids", () => {
    const ids = turnIds("session-a", "fork-1");
    expect(ids.conversationId).toMatch(UUID_RE);
    expect(ids.rootConversationId).toMatch(UUID_RE);
    expect(ids.trajectoryId).toMatch(UUID_RE);
  });

  it("is deterministic for the same thread", () => {
    expect(turnIds("session-a", "fork-1")).toEqual(turnIds("session-a", "fork-1"));
    expect(turnIds("session-a")).toEqual(turnIds("session-a"));
  });
});

describe("lastStepIndex and priorModelRequests", () => {
  it("counts every user input, model reply, and each tool response as a step", () => {
    const firstTurn = {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    };
    expect(lastStepIndex(firstTurn)).toBe(0);
    expect(priorModelRequests(firstTurn)).toBe(0);

    const afterParallelTools = {
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        {
          role: "model",
          parts: [
            { functionCall: { id: "1", name: "a", args: {} } },
            { functionCall: { id: "2", name: "b", args: {} } },
          ],
        },
        {
          role: "model",
          parts: [
            { functionResponse: { id: "1", name: "a", response: {} } },
            { functionResponse: { id: "2", name: "b", response: {} } },
          ],
        },
      ],
    };
    expect(lastStepIndex(afterParallelTools)).toBe(3);
    expect(priorModelRequests(afterParallelTools)).toBe(1);
  });

  it("returns 0 without contents", () => {
    expect(lastStepIndex({})).toBe(0);
    expect(priorModelRequests({})).toBe(0);
  });
});

describe("an input stopped before any reply", () => {
  const request = { contents: [{ role: "user" }, { role: "user" }] };

  it("counts as one request already made and one closed execution", () => {
    expect(priorModelRequests(request)).toBe(1);
    expect(lastStepIndex(request)).toBe(1);
    expect(lastExecutionId("session-a", undefined, request)).toMatch(UUID_RE);
  });
});

describe("lastExecutionId", () => {
  it("is undefined with no prior completed execution", () => {
    expect(
      lastExecutionId("session-a", undefined, { contents: [{ role: "user" }] }),
    ).toBeUndefined();
    expect(
      lastExecutionId("session-a", undefined, {
        contents: [
          { role: "user", parts: [{ text: "hi" }] },
          { role: "model", parts: [{ functionCall: { id: "1", name: "a", args: {} } }] },
          { role: "model", parts: [{ functionResponse: { id: "1", name: "a", response: {} } }] },
        ],
      }),
    ).toBeUndefined();
  });

  it("is a valid uuid once a new user input follows a model reply", () => {
    const request = { contents: [{ role: "user" }, { role: "model" }, { role: "user" }] };
    const id = lastExecutionId("session-a", undefined, request);
    expect(id).toMatch(UUID_RE);
  });

  it("differs between 1 and 2 completed executions", () => {
    const oneExecution = { contents: [{ role: "user" }, { role: "model" }, { role: "user" }] };
    const twoExecutions = {
      contents: [
        { role: "user" },
        { role: "model" },
        { role: "user" },
        { role: "model" },
        { role: "user" },
      ],
    };
    const first = lastExecutionId("session-a", undefined, oneExecution);
    const second = lastExecutionId("session-a", undefined, twoExecutions);
    expect(first).not.toBe(second);
  });

  it("is trajectory-scoped — different threadId yields a different id for the same contents", () => {
    const request = { contents: [{ role: "user" }, { role: "model" }, { role: "user" }] };
    const main = lastExecutionId("session-a", undefined, request);
    const fork = lastExecutionId("session-a", "fork-1", request);
    expect(fork).not.toBe(main);
  });

  it("is deterministic for the same inputs", () => {
    const request = { contents: [{ role: "user" }, { role: "model" }, { role: "user" }] };
    expect(lastExecutionId("session-a", "fork-1", request)).toBe(
      lastExecutionId("session-a", "fork-1", request),
    );
  });
});

describe("attempts the service refused", () => {
  it("move the step label on by one each, for that trajectory only", () => {
    const request = {
      contents: [{ role: "user" }],
      labels: { cascade_id: "c", last_step_index: "0" },
    };
    expect(withRefusedAttemptSteps(request, "trajectory-refused")).toBe(request);
    noteRefusedAttempt("trajectory-refused");
    noteRefusedAttempt("trajectory-refused");
    expect(withRefusedAttemptSteps(request, "trajectory-refused").labels).toEqual({
      cascade_id: "c",
      last_step_index: "2",
    });
    expect(withRefusedAttemptSteps(request, "trajectory-other")).toBe(request);
  });
});
