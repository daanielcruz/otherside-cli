import { afterEach, describe, expect, test } from "bun:test";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import type { OutgoingPrompt, RunSubmittedTurn } from "@/store/turn-run/index.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import { passingPromptHookGate } from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import {
  type RemoteMessage,
  routeIncomingMessage,
} from "@/ui/app/remote/string-view-remote-sync.ts";

afterEach(() => queueActions.clear());

function collect() {
  const calls: { queued: RemoteMessage[]; submitted: OutgoingPrompt[] } = {
    queued: [],
    submitted: [],
  };
  return {
    calls,
    route: (isTurnLive: boolean) => ({
      isTurnLive,
      queue: (message: RemoteMessage) => calls.queued.push(message),
      submit: async (prompt: OutgoingPrompt) => {
        calls.submitted.push(prompt);
      },
    }),
  };
}

/** Puts a remote message in the queue the way the remote sync does. */
function queueRemote(message: RemoteMessage): void {
  const id = `remote-${message.text}`;
  queueActions.push({
    id,
    text: message.text,
    expanded: message.text,
    remotePayload: message.payload,
  });
}

/** The prompt submission a typed prompt goes through, over a turn runner the test controls. */
function realSubmission(runSubmittedTurn: RunSubmittedTurn) {
  const shown: ErrorMeta[] = [];
  let wakes = 0;
  const submit = createSubmitPrompt({
    turnGuard: new TurnGuard(),
    promptHookGate: passingPromptHookGate,
    runSubmittedTurn,
    handleSlash: () => false,
    requestBackgroundResume: () => {
      wakes += 1;
    },
    showDismissibleError: (meta) => {
      shown.push(meta);
    },
  });
  return { submit, shown, wakes: () => wakes };
}

/** Rejections nobody handled while `work` ran and the event loop settled after it. */
async function unhandledRejectionsDuring(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", record);
  try {
    await work();
    await Bun.sleep(20);
  } finally {
    process.off("unhandledRejection", record);
  }
  return unhandled;
}

describe("routeIncomingMessage", () => {
  test("a live turn queues instead of racing the dispatch", async () => {
    const { calls, route } = collect();
    await routeIncomingMessage({ text: "from phone" }, route(true));
    expect(calls.queued).toEqual([{ text: "from phone" }]);
    expect(calls.submitted).toHaveLength(0);
  });

  test("an idle session submits the message as remote input", async () => {
    const { calls, route } = collect();
    await routeIncomingMessage({ text: "from phone" }, route(false));
    expect(calls.queued).toHaveLength(0);
    expect(calls.submitted.map(({ text, turnOptions }) => ({ text, turnOptions }))).toEqual([
      { text: "from phone", turnOptions: { isRemote: true } },
    ]);
  });

  test("blocks travel with the submitted message", async () => {
    const blocks: ContentBlock[] = [{ type: "text", text: "hi" }];
    const { calls, route } = collect();
    await routeIncomingMessage({ text: "hi", blocks }, route(false));
    expect(calls.submitted[0]?.turnOptions).toEqual({ isRemote: true, blocks });
  });

  test("an idle session joins the end of the queue while input waits, and promotes it all together", async () => {
    queueActions.push({ id: "waiting", text: "fixture waiting", expanded: "fixture waiting" });
    const runs: string[] = [];
    const submission = realSubmission(async (text) => {
      runs.push(text);
    });
    const payload = { text: "fixture from phone" };

    await routeIncomingMessage(
      { text: "fixture from phone", payload },
      { isTurnLive: false, queue: queueRemote, submit: submission.submit },
    );

    expect(runs).toEqual([]);
    expect(getQueueMessages().map((entry) => [entry.id, entry.remotePayload])).toEqual([
      ["waiting", undefined],
      ["remote-fixture from phone", payload],
    ]);
    expect(submission.wakes()).toBe(1);
  });

  test("a failure on the idle path opens the dismiss-only panel instead of escaping", async () => {
    const submission = realSubmission(async () => {
      throw new Error("fixture remote turn failure");
    });

    const unhandled = await unhandledRejectionsDuring(() =>
      routeIncomingMessage(
        { text: "fixture from phone" },
        { isTurnLive: false, queue: queueRemote, submit: submission.submit },
      ),
    );

    expect(unhandled).toEqual([]);
    expect(submission.shown.map((meta) => [meta.summary, meta.actions])).toEqual([
      ["fixture remote turn failure", [{ id: "cancel", label: "Dismiss" }]],
    ]);
  });
});
