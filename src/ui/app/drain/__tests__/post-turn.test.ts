import { afterEach, describe, expect, it } from "bun:test";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { Session } from "@/engine/session/index.ts";
import { getQueueMessages, queueActions } from "@/store/index.ts";
import { createPromoteContinuation } from "@/ui/app/dispatch/promote-continuation.ts";
import {
  activeDeliveryFixture,
  passingPromptHookGate,
  readFixtureScreening,
} from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPendingInputDrainer } from "@/ui/app/drain/pending-input-drainer.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";

afterEach(() => queueActions.clear());

const drain = createPostTurnDrain(readFixtureScreening);

// Promotions that never write a record; one that does gets a disposable home.
const unwrittenSession = new Session("post-turn-unwritten", "/fixture-workspace");

describe("queued input selection and acceptance", () => {
  it("ends a screened local chain before an unscreened remote follower", () => {
    queueActions.push({
      id: "local",
      text: "local",
      expanded: "local",
      screening: { state: "passed", under: readFixtureScreening(), additionalContext: [] },
    });
    queueActions.push({
      id: "remote",
      text: "remote",
      expanded: "remote",
      remotePayload: { queueId: "remote" },
    });
    expect(drain().entries?.map((entry) => entry.id)).toEqual(["local"]);
    expect(getQueueMessages()).toHaveLength(2);
  });

  it("rechecks promotion freshness at acceptance and leaves stale input queued for rescreening", async () => {
    let fresh = { hooks: '[{"command":"hook"}]', permissionMode: "plan" };
    queueActions.push({
      id: "local",
      text: "local",
      expanded: "local",
      screening: { state: "passed", under: { ...fresh }, additionalContext: ["OLD_CONTEXT"] },
    });
    let wakes = 0;
    const promote = createPromoteContinuation({
      readScreening: () => fresh,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: new TurnGuard(),
      handleSlash: () => false,
      requestBackgroundResume: () => {
        wakes += 1;
      },
      runSubmittedTurn: async (_text, opts) => {
        fresh = { ...fresh, permissionMode: "default" };
        if (opts?.canAccept?.()) opts.onAccepted?.();
      },
    });
    expect(await promote(createPostTurnDrain(() => fresh)())).toBe(false);
    expect(getQueueMessages().map((entry) => entry.id)).toEqual(["local"]);
    expect(wakes).toBe(1);
  });
  it("promotes three pending prompts once, each screened on its own, and acknowledges only the selected snapshot", async () => {
    const entries = ["first", "second", "third"].map((text) => ({
      id: text,
      text,
      expanded: text,
    }));
    for (const entry of entries) queueActions.push(entry);
    const selected = drain();
    queueActions.push({ id: "later", text: "later", expanded: "later" });
    const guard = new TurnGuard();
    const screened: string[] = [];
    const calls: string[] = [];
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: guard,
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      promptHookGate: async (text, run) => {
        screened.push(text);
        await run([`context for ${text}`]);
        return true;
      },
      runSubmittedTurn: async (text, opts) => {
        calls.push(text);
        expect(opts?.queuedEntries).toEqual(
          entries.map((entry) => ({ ...entry, hookContext: [`context for ${entry.text}`] })),
        );
        expect(opts?.withdrawnEntries).toBeUndefined();
        const generation = guard.begin(opts?.reservation)!;
        opts?.onAccepted?.();
        guard.settle(generation);
      },
    });
    expect(await promote(selected)).toBe(true);
    expect(screened).toEqual(["first", "second", "third"]);
    expect(calls).toEqual(["first\nsecond\nthird"]);
    expect(getQueueMessages().map((entry) => entry.id)).toEqual(["later"]);
  });

  it("promotes the prompts their hooks pass and hands the blocked one over for withdrawal", async () => {
    for (const id of ["first", "blocked", "third"]) {
      queueActions.push({ id, text: id, expanded: id });
    }
    const guard = new TurnGuard();
    const calls: {
      text: string;
      delivered: string[] | undefined;
      withdrawn: string[] | undefined;
    }[] = [];
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: guard,
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      promptHookGate: async (text, run) => {
        if (text === "blocked") return false;
        await run([]);
        return true;
      },
      runSubmittedTurn: async (text, opts) => {
        calls.push({
          text,
          delivered: opts?.queuedEntries?.map((entry) => entry.id),
          withdrawn: opts?.withdrawnEntries?.map((entry) => entry.id),
        });
        if (!opts?.canAccept?.()) return;
        const generation = guard.begin(opts.reservation)!;
        opts.onAccepted?.();
        guard.settle(generation);
      },
    });
    expect(await promote(drain())).toBe(true);
    expect(calls).toEqual([
      { text: "first\nthird", delivered: ["first", "third"], withdrawn: ["blocked"] },
    ]);
    expect(getQueueMessages()).toEqual([]);
  });

  for (const command of ["/help", "!printf fixture"]) {
    it(`steers the running turn with the prompts around ${command}, which waits for the turn to end`, async () => {
      for (const text of ["first", "second", command, "third"]) {
        queueActions.push({ id: text, text, expanded: text });
      }
      const { delivery, dispose } = activeDeliveryFixture("active-command-skipped");
      try {
        const activeDrain = createPendingInputDrainer({
          promptHookGate: passingPromptHookGate,
          readScreening: readFixtureScreening,
        });
        expect((await activeDrain(delivery)).map((message) => message.text)).toEqual([
          "first",
          "second",
          "third",
        ]);
        expect(await activeDrain(delivery)).toEqual([]);
        expect(getQueueMessages().map((message) => message.text)).toEqual([command]);
        expect(drain().entries?.map((message) => message.text)).toEqual([command]);
      } finally {
        dispose();
      }
    });

    it(`keeps ${command} as an individual FIFO barrier`, () => {
      for (const [index, text] of ["first", "second", command, "third", "fourth"].entries()) {
        queueActions.push({ id: String(index), text, expanded: text });
      }
      expect(drain().nextText).toBe("first\nsecond");
      queueActions.removeByIds(["0", "1"]);
      expect(drain().entries?.map((entry) => entry.expanded)).toEqual([command]);
      queueActions.removeById("2");
      expect(drain().nextText).toBe("third\nfourth");
    });
  }

  it("sends each entry of a mixed queue in order, a command or shell line going alone", () => {
    const texts = ["p one", "/help", "p two", "!echo fixture", "p three", "p four"];
    for (const [index, text] of texts.entries()) {
      queueActions.push({ id: String(index), text, expanded: text });
    }
    const batches: string[][] = [];
    for (let selection = drain(); selection.entries; selection = drain()) {
      batches.push(selection.entries.map((entry) => entry.expanded));
      queueActions.removeByIds(selection.entries.map((entry) => entry.id));
    }
    expect(batches).toEqual([
      ["p one"],
      ["/help"],
      ["p two"],
      ["!echo fixture"],
      ["p three", "p four"],
    ]);
  });

  it("lets a prompt with an @ lead a batch but never join one", () => {
    const texts = ["a1 plain", "look at @note.txt please", "a2 plain", "mail me@fixture.dev"];
    for (const [index, text] of texts.entries()) {
      queueActions.push({ id: String(index), text, expanded: text });
    }
    expect(drain().entries?.map((entry) => entry.expanded)).toEqual(["a1 plain"]);
    queueActions.removeById("0");
    expect(drain().entries?.map((entry) => entry.expanded)).toEqual([
      "look at @note.txt please",
      "a2 plain",
    ]);
  });

  it("holds the whole queue while the head's hooks still run", () => {
    queueActions.push({
      id: "held",
      text: "held",
      expanded: "held",
      screening: { state: "pending" },
    });
    queueActions.push({ id: "behind", text: "behind", expanded: "behind" });
    expect(drain()).toEqual({ nextText: null });
  });

  it("sends the prompts ahead of one whose hooks still run, and stops there", () => {
    queueActions.push({ id: "first", text: "first", expanded: "first" });
    queueActions.push({
      id: "held",
      text: "held",
      expanded: "held",
      screening: { state: "pending" },
    });
    queueActions.push({ id: "behind", text: "behind", expanded: "behind" });
    expect(drain().entries?.map((entry) => entry.id)).toEqual(["first"]);
  });

  it("sends a prompt whose Enter-time answer went stale alone, to be screened again", () => {
    const under = { hooks: '[{"command":"old"}]', permissionMode: "default" };
    queueActions.push({
      id: "stale",
      text: "stale",
      expanded: "stale",
      screening: { state: "passed", additionalContext: ["old context"], under },
    });
    queueActions.push({ id: "next", text: "next", expanded: "next" });
    const selected = drain().entries ?? [];
    expect(selected.map((entry) => entry.id)).toEqual(["stale"]);
    expect(selected[0]?.screening).toBeUndefined();
    queueActions.removeById("stale");
    queueActions.push({
      id: "fresh",
      text: "fresh",
      expanded: "fresh",
      screening: { state: "passed", additionalContext: [], under: readFixtureScreening() },
    });
    queueActions.push({
      id: "stale-behind",
      text: "stale behind",
      expanded: "stale behind",
      screening: { state: "passed", additionalContext: [], under },
    });
    expect(drain().entries?.map((entry) => entry.id)).toEqual(["next", "fresh"]);
  });

  it("batches a prompt that starts with an absolute path with its neighbours", async () => {
    const texts = ["look at this", "/fixture-workspace/app broke the build", "and fix it"];
    for (const [index, text] of texts.entries()) {
      queueActions.push({ id: String(index), text, expanded: text });
    }
    expect(drain().entries?.map((entry) => entry.expanded)).toEqual(texts);
    const { delivery, dispose } = activeDeliveryFixture("active-path-prompt");
    try {
      const drained = await createPendingInputDrainer({
        promptHookGate: passingPromptHookGate,
        readScreening: readFixtureScreening,
      })(delivery);
      expect(drained.map((message) => message.text)).toEqual(texts);
    } finally {
      dispose();
    }
  });

  it("executes a recognized slash without submitting its trailing prompts", async () => {
    queueActions.push({ id: "command", text: "/help", expanded: "/help" });
    queueActions.push({ id: "prompt", text: "next", expanded: "next" });
    const commands: string[] = [];
    const receipts: string[] = [];
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: new TurnGuard(),
      handleSlash: (text) => {
        commands.push(text);
        return true;
      },
      acknowledgeCommand: (id) => {
        receipts.push(id);
      },
      requestBackgroundResume: () => {},
      runSubmittedTurn: async () => {
        throw new Error("Command reached the model");
      },
    });
    expect(await promote(drain())).toBe(true);
    expect(commands).toEqual(["/help"]);
    expect(receipts).toEqual(["command"]);
    expect(getQueueMessages().map((entry) => entry.id)).toEqual(["prompt"]);
  });
  it("selects FIFO without removing input or publishing a receipt", () => {
    queueActions.push({ id: "command", text: "/help", expanded: "/help" });
    queueActions.push({ id: "text", text: "next", expanded: "next" });
    expect(drain().entries?.[0]?.id).toBe("command");
    expect(getQueueMessages().map((entry) => entry.id)).toEqual(["command", "text"]);
  });

  it("leaves a rejected dispatch recoverable", async () => {
    queueActions.push({ id: "q", text: "hello", expanded: "hello" });
    const guard = new TurnGuard();
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: guard,
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      runSubmittedTurn: async () => {},
    });
    expect(await promote(drain())).toBe(false);
    expect(getQueueMessages()).toHaveLength(1);
    expect(guard.active).toBe(false);
  });

  it("preserves slash fallback content and acknowledges only the accepted ID", async () => {
    const blocks = [{ type: "text" as const, text: "separate pasted block" }];
    const pastedImages = [{ id: 7, data: "fake-image", mediaType: "image/png" }];
    const remotePayload = { queueId: "remote-id" };
    queueActions.push({
      id: "q",
      text: "/fixture/path",
      expanded: "/fixture/path",
      blocks,
      pastedImages,
      remotePayload,
    });
    const guard = new TurnGuard();
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: guard,
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      runSubmittedTurn: async (text, opts) => {
        expect(text).toBe("/fixture/path");
        expect(opts?.suppressUserTranscript).not.toBe(true);
        expect(opts?.queuedEntries?.[0]?.blocks).toEqual(blocks);
        expect(opts?.queuedEntries?.[0]?.pastedImages).toEqual(pastedImages);
        expect(opts?.queuedEntries?.[0]?.remotePayload).toEqual(remotePayload);
        expect(getQueueMessages()).toHaveLength(1);
        queueActions.push({ id: "new", text: "new", expanded: "new" });
        const generation = guard.begin(opts?.reservation)!;
        opts?.onAccepted?.();
        expect(getQueueMessages().map((entry) => entry.id)).toEqual(["new"]);
        guard.settle(generation);
      },
    });
    expect(await promote(drain())).toBe(true);
    expect(getQueueMessages().map((entry) => entry.id)).toEqual(["new"]);
  });

  // A blocked prompt leaves the queue with its notice, as one the running turn
  // takes in does: kept queued, it would be screened and refused again by every
  // later promotion and hold back everything behind it.
  it("withdraws a batch whose hooks block every prompt and promotes what is still queued afresh", async () => {
    for (const text of ["first", "second", "third", "/help"]) {
      queueActions.push({ id: text, text, expanded: text });
    }
    const { delivery, settledWrites, dispose } = activeDeliveryFixture("post-turn-all-blocked");
    try {
      const guard = new TurnGuard();
      let wakes = 0;
      let runs = 0;
      const promote = createPromoteContinuation({
        readScreening: readFixtureScreening,
        session: delivery.session,
        currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
        setTranscript: () => {},
        showDismissibleError: () => {},
        turnGuard: guard,
        handleSlash: () => false,
        requestBackgroundResume: () => {
          wakes += 1;
        },
        runSubmittedTurn: async () => {
          runs += 1;
        },
        promptHookGate: async () => false,
      });
      expect(await promote(drain())).toBe(true);
      await settledWrites();
      expect(guard.active).toBe(false);
      expect([wakes, runs]).toEqual([1, 0]);
      expect(getQueueMessages().map((entry) => entry.id)).toEqual(["/help"]);
      expect(
        delivery.session.records.map((record) =>
          record.type === "injection_dequeued" ? record.queueId : record.type,
        ),
      ).toEqual(["first", "second", "third"]);
    } finally {
      dispose();
    }
  });

  it("rejects a batch hook result after Esc and preserves the newer reservation", async () => {
    for (const id of ["first", "second", "third"]) {
      queueActions.push({ id, text: id, expanded: id });
    }
    const guard = new TurnGuard();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let runs = 0;
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: guard,
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      runSubmittedTurn: async () => {
        runs += 1;
      },
      promptHookGate: async (_text, run) => {
        entered.resolve();
        await release.promise;
        await run([]);
        return true;
      },
    });
    const pending = promote(drain());
    await entered.promise;
    guard.abort();
    const fresh = guard.reserve()!;
    release.resolve();
    expect(await pending).toBe(false);
    expect(runs).toBe(0);
    expect(getQueueMessages().map((entry) => entry.id)).toEqual(["first", "second", "third"]);
    expect(guard.owns(fresh)).toBe(true);
  });

  it("rethrows a failure after acceptance instead of reporting the batch as unsent", async () => {
    queueActions.push({ id: "q", text: "hello", expanded: "hello" });
    const guard = new TurnGuard();
    const reported: string[] = [];
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: (meta) => {
        reported.push(meta.title);
      },
      turnGuard: guard,
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      promptHookGate: async (_text, run) => {
        await run([]);
        return true;
      },
      runSubmittedTurn: async (_text, opts) => {
        if (!opts?.canAccept?.()) throw new Error("the batch was refused");
        guard.begin(opts.reservation);
        opts.onAccepted?.();
        throw new Error("fixture failure after acceptance");
      },
    });
    await expect(promote(drain())).rejects.toThrow("fixture failure after acceptance");
    expect(reported).toEqual([]);
    expect(getQueueMessages()).toEqual([]);
  });

  it("does not dispatch or acknowledge under another reservation", async () => {
    queueActions.push({ id: "q", text: "hello", expanded: "hello" });
    const guard = new TurnGuard();
    const ticket = guard.reserve()!;
    let calls = 0;
    const promote = createPromoteContinuation({
      readScreening: readFixtureScreening,
      session: unwrittenSession,
      currentConfig: () => ({ defaultProvider: "anthropic", defaultModel: "fixture-model" }),
      setTranscript: () => {},
      showDismissibleError: () => {},
      turnGuard: guard,
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      runSubmittedTurn: async () => {
        calls += 1;
      },
    });
    expect(await promote(drain())).toBe(false);
    expect(calls).toBe(0);
    expect(getQueueMessages()).toHaveLength(1);
    expect(guard.owns(ticket)).toBe(true);
  });
});
