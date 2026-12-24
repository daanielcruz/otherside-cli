import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearInbox, enqueue } from "@/engine/agents/inbox.ts";
import {
  defaultEffortForModel,
  defaultModelForProvider,
  effortLevelsForModel,
  findModel,
} from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import type { DrainedNotification } from "@/engine/queue/priority.ts";
import { deliverNotificationRecords } from "@/engine/queue/runtime/turn/tool-dispatch.ts";
import { appendRecord, loadSessionForResume } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session, type SessionRecord } from "@/engine/session/record/index.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { createPasteStore } from "@/store/paste-store/index.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { createQueueHelpers } from "@/ui/app/drain/queue.ts";

registerAllProviders();

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "queue-helpers-"));
});

afterEach(() => {
  emitQueue._resetForTests();
  clearInbox();
  queueActions.clear();
  removeScratch(base);
  // The fixture broker claims the process registration on construction; leaving it
  // claimed would answer for a route later files never set.
  for (const broker of brokers.splice(0)) broker.release();
});

const brokers: Broker[] = [];

function setup(config: UserConfig = DEFAULT_CONFIG, pasteStore = createPasteStore("session-qh")) {
  const broker = registerFixtureBroker(
    new Broker(
      {
        provider: "anthropic",
        model: "claude-sonnet-5",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      },
      { findModel, effortLevelsForModel, defaultEffortForModel, defaultModelForProvider },
    ),
  );
  const session = new Session("session-qh", base);
  const helpers = createQueueHelpers({
    pasteStoreRef: { current: pasteStore },
    session,
    broker,
    compactTerminalRef: { current: false },
    currentConfig: () => config,
  });
  return { broker, session, helpers };
}

describe("restoring queued pastes", () => {
  it("restores expanded text after clear even when the old paste id is reused", async () => {
    queueActions.clear();
    const store = createPasteStore("session-qh");
    const { helpers, session } = setup(DEFAULT_CONFIG, store);
    const paste = store.add({ type: "text", content: "original\nsecond\nthird\nfourth" });
    helpers.pushQueued(`read ${paste.placeholder}`);
    store.clear();
    store.add({ type: "text", content: "wrong replacement" });
    expect(helpers.popAllQueued()).toBe("read original\nsecond\nthird\nfourth");
    await enqueueWrite(sessionPathForCwd(session.cwd, session.id), async () => {});
  });
});

describe("applyPendingChange", () => {
  it("effort change lands on broker state immediately (next request reads it)", () => {
    const { broker, helpers } = setup();
    helpers.applyPendingChange({ kind: "set_effort", effort: "medium" });
    expect(broker.read().effort).toBe("medium");
  });

  it("refreshes the un-flushed boot meta so the first prompt records the new state", () => {
    const { broker, session, helpers } = setup();
    session.pendingMeta = sessionMetaFromBrokerState(
      session,
      broker.read(),
      "2026-07-02T00:00:00Z",
    );
    helpers.applyPendingChange({ kind: "set_effort", effort: "low" });
    expect(session.pendingMeta).not.toBeNull();
    if (session.pendingMeta?.type !== "session_meta") throw new Error("expected meta");
    expect(session.pendingMeta.effort).toBe("low");
  });

  it("settles an unavailable saved ultracode effort without opening another panel", () => {
    const { broker, helpers } = setup({ ...DEFAULT_CONFIG, ultracodeEffort: "xhigh" });
    helpers.applyPendingChange({
      kind: "set_model",
      provider: "antigravity",
      model: "gemini-4-carbon",
    });
    helpers.applyPendingChange({ kind: "set_ultracode", enabled: true });
    expect(broker.read()).toMatchObject({ ultracode: true, effort: "high" });
  });

  it("enables ultracode without inventing effort levels for an effort-less model", () => {
    const { broker, helpers } = setup();
    helpers.applyPendingChange({ kind: "set_model", provider: "kimi", model: "kimi-for-coding" });
    helpers.applyPendingChange({ kind: "set_ultracode", enabled: true });
    expect(broker.read()).toMatchObject({ ultracode: true, effort: null });
  });

  it("leaves pendingMeta null once already flushed", () => {
    const { session, helpers } = setup();
    session.pendingMeta = null;
    helpers.applyPendingChange({ kind: "set_effort", effort: "low" });
    expect(session.pendingMeta).toBeNull();
  });
});

function registerFixtureBroker(broker: Broker): Broker {
  brokers.push(broker);
  return broker;
}

describe("the queue's session records", () => {
  /** The session's records as a resume reads them, once `count` of `type` were written. */
  async function recordsOnceWritten(session: Session, type: SessionRecord["type"], count: number) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (session.records.filter((record) => record.type === type).length >= count) break;
      await Bun.sleep(5);
    }
    await enqueueWrite(sessionPathForCwd(session.storageCwd, session.id), async () => {});
    return (await loadSessionForResume(session.id, base)).records;
  }

  it("records a queued prompt's text without the bytes of its pasted image", async () => {
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    try {
      const pasteStore = createPasteStore("session-qh");
      const { session, helpers } = setup(DEFAULT_CONFIG, pasteStore);
      const { placeholder } = pasteStore.add({
        type: "image",
        content: "Zml4dHVyZS1pbWFnZQ==",
        mediaType: "image/png",
      });
      helpers.pushQueued(`fixture prompt ${placeholder}`);

      const [queued] = getQueueMessages();
      if (!queued) throw new Error("expected the prompt in the queue");
      expect(queued.pastedImages?.map((image) => image.data)).toEqual(["Zml4dHVyZS1pbWFnZQ=="]);
      expect(queued.blocks?.some((block) => block.type === "image")).toBe(true);
      const records = await recordsOnceWritten(session, "injection_queued", 1);
      expect(records).toEqual([
        {
          type: "injection_queued",
          ts: expect.any(String),
          text: `fixture prompt ${placeholder}`,
          source: "user",
          queueId: queued.id,
          originalText: `fixture prompt ${placeholder}`,
        },
      ]);
    } finally {
      queueActions.clear();
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    }
  });

  it("empties the queue and records the withdrawal of every entry", async () => {
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    try {
      const { session, helpers } = setup();
      helpers.pushQueued("fixture first");
      helpers.pushQueued("fixture second");
      const ids = getQueueMessages().map((entry) => entry.id);

      expect(helpers.withdrawAllQueued().map((entry) => entry.id)).toEqual(ids);

      expect(getQueueMessages()).toEqual([]);
      const records = await recordsOnceWritten(session, "injection_dequeued", ids.length);
      expect(
        records.flatMap((record) =>
          record.type === "injection_dequeued" && record.queueId ? [record.queueId] : [],
        ),
      ).toEqual(ids);
    } finally {
      queueActions.clear();
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    }
  });
});

describe("taking the queue back with Up", () => {
  it("hands back an image whose paste store was replaced, under the placeholder of its new home", () => {
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    try {
      const { broker, session } = setup();
      const pasteStoreRef = { current: createPasteStore("session-qh") };
      const helpers = createQueueHelpers({
        pasteStoreRef,
        session,
        broker,
        compactTerminalRef: { current: false },
        currentConfig: () => DEFAULT_CONFIG,
      });
      const { placeholder } = pasteStoreRef.current.add({
        type: "image",
        content: "Zml4dHVyZS1pbWFnZQ==",
        mediaType: "image/png",
      });
      helpers.pushQueued(`look ${placeholder}`);
      // A /clear keeps the queue and starts a fresh store, which already holds another image.
      pasteStoreRef.current = createPasteStore("session-qh");
      pasteStoreRef.current.add({ type: "image", content: "b3RoZXI=", mediaType: "image/png" });

      const restored = helpers.popAllQueued();

      const id = Number(/\[Image #(\d+)\]/.exec(restored ?? "")?.[1]);
      expect(restored).toBe(`look [Image #${id}]`);
      expect(pasteStoreRef.current.get(id)).toMatchObject({
        type: "image",
        content: "Zml4dHVyZS1pbWFnZQ==",
      });
    } finally {
      queueActions.clear();
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    }
  });

  it("restores an attached image without an inline placeholder exactly once", () => {
    const pasteStore = createPasteStore("session-qh");
    const { helpers } = setup(DEFAULT_CONFIG, pasteStore);
    const entry = {
      id: "attached",
      text: "look",
      expanded: "look",
      pastedImages: [{ id: 8, data: "Zml4dHVyZQ==", mediaType: "image/png" }],
    };
    const restored = helpers.restoreQueuedEntry(entry);
    expect(restored).toBe("[Image #1] look");
    expect(
      helpers.restoreQueuedEntry({
        ...entry,
        expanded: restored,
        pastedImages: [{ ...entry.pastedImages[0]!, id: 1 }],
      }),
    ).toBe(restored);
    expect(pasteStore.list()).toHaveLength(1);
  });

  it("keeps the placeholder of an image still in the store it was pasted into", () => {
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    try {
      const pasteStore = createPasteStore("session-qh");
      const { helpers } = setup(DEFAULT_CONFIG, pasteStore);
      const { placeholder } = pasteStore.add({
        type: "image",
        content: "Zml4dHVyZS1pbWFnZQ==",
        mediaType: "image/png",
      });
      helpers.pushQueued(`look ${placeholder}`);

      expect(helpers.popAllQueued()).toBe(`look ${placeholder}`);
      expect(pasteStore.list()).toHaveLength(1);
    } finally {
      queueActions.clear();
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    }
  });
});

const notificationKinds = ["agent message", "task notification"] as const;

function queueNotification(kind: (typeof notificationKinds)[number]): void {
  if (kind === "agent message") {
    expect(enqueue("main", "same text", undefined, "worker").delivered).toBe(true);
    return;
  }
  emitQueue.emitForCompletion({
    class: "deferred_output",
    ownerId: undefined,
    isSubagentOwned: false,
    payload: {
      kind: "task_notification_xml",
      text: "<task-notification>\n<task-id>worker</task-id>\n<summary>same text</summary>\n</task-notification>",
    },
    replayKey: "bg:worker:1",
  });
}

async function flushNotifications(agent: Agent, notifications: readonly DrainedNotification[]) {
  for await (const _event of deliverNotificationRecords(agent, notifications)) {
    /* consume delivery */
  }
  await enqueueWrite(
    sessionPathForCwd(agent.deps.session.storageCwd, agent.deps.session.id),
    async () => {},
  );
}

describe("agent-owned queued input", () => {
  it.each([
    ...notificationKinds,
  ])("interrupt leaves a queued %s for the next turn", async (kind) => {
    const { session, broker, helpers } = setup();
    const agent = new Agent({ session, broker, config: DEFAULT_CONFIG });
    emitQueue.setTurnActive(true);
    queueNotification(kind);
    const pending = emitQueue.peek()[0]!;
    // User input owns a separate queue, even if both identity and text collide.
    queueActions.push({ id: pending.notificationId!, text: "same text", expanded: "same text" });

    agent.cancel();
    expect(helpers.popAllQueued()).toBe("same text");
    expect(getQueueMessages()).toHaveLength(0);
    expect(emitQueue.peek()).toHaveLength(1);
    expect(emitQueue.peek()[0]!.notificationId).toBe(pending.notificationId);
    emitQueue.setTurnActive(false);
    const next = emitQueue.setTurnActive(true)!;
    expect(next.notifications).toHaveLength(1);
    expect(next.notifications[0]!.text).toContain("same text");
    expect(emitQueue.drainForBoundary("mid_turn").notifications).toHaveLength(0);
    await flushNotifications(agent, next.notifications);
  });

  it.each([
    ...notificationKinds,
  ])("quit and resume delivers an accepted %s exactly once", async (kind) => {
    const { session, broker, helpers } = setup();
    session.id = crypto.randomUUID();
    new Agent({ session, broker, config: DEFAULT_CONFIG });
    await appendRecord(session, {
      type: "user_message",
      ts: "2026-01-01T00:00:00Z",
      content: "start",
    });
    queueNotification(kind);
    const pending = emitQueue.peek()[0]!;
    queueActions.push({ id: pending.notificationId!, text: "same text", expanded: "same text" });
    helpers.withdrawAllQueued();
    await enqueueWrite(sessionPathForCwd(session.storageCwd, session.id), async () => {});
    emitQueue._resetForTests();
    clearInbox();

    const loaded = await loadSessionForResume(session.id, session.cwd);
    const resumed = new Session(session.id, session.cwd);
    resumed.records.push(...loaded.records);
    const agent = new Agent({ session: resumed, broker, config: DEFAULT_CONFIG });
    expect(emitQueue.peek()).toHaveLength(1);
    expect(emitQueue.peek()[0]!.notificationId).toBe(pending.notificationId);
    const delivered = emitQueue.drainForBoundary("turn_start");
    expect(delivered.notifications).toHaveLength(1);
    await flushNotifications(agent, delivered.notifications);
    emitQueue._resetForTests();
    clearInbox();

    const again = await loadSessionForResume(session.id, session.cwd);
    const next = new Session(session.id, session.cwd);
    next.records.push(...again.records);
    new Agent({ session: next, broker, config: DEFAULT_CONFIG });
    expect(emitQueue.peek()).toHaveLength(0);
    expect(
      again.records.filter(
        (record) =>
          record.type === "attachment" &&
          record.attachment.type === "queued_command" &&
          record.attachment.notificationId === pending.notificationId,
      ),
    ).toHaveLength(1);
  });

  it("requeues a drained notification when the process exits before its delivery record", async () => {
    const { session, broker } = setup();
    new Agent({ session, broker, config: DEFAULT_CONFIG });
    queueNotification("agent message");
    expect(emitQueue.drainForBoundary("turn_start").notifications).toHaveLength(1);
    emitQueue._resetForTests();
    clearInbox();
    new Agent({ session, broker, config: DEFAULT_CONFIG });
    expect(emitQueue.drainForBoundary("turn_start").notifications).toHaveLength(1);
  });
});

describe("pulling a queue containing spoken entries back to the prompt", () => {
  it("withdraws spoken entries cleanly instead of returning them as typed prompt text", async () => {
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    try {
      const { session, helpers } = setup();
      let withdrawnCount = 0;
      queueActions.push({
        id: "q-spoken-1",
        text: "Check the build.",
        expanded: "Check the build.",
        origin: "voice",
        spoken: {
          requestId: "req-1",
          callerMayNotKnow: true,
          prepareAtRest: () => {},
          abortAtRest: () => {},
          onWithdrawn: () => {
            withdrawnCount += 1;
          },
        },
      });

      expect(helpers.popAllQueued()).toBeNull();
      expect(withdrawnCount).toBe(1);
      expect(getQueueMessages()).toHaveLength(0);

      helpers.pushQueued("typed follow-up");
      queueActions.push({
        id: "q-spoken-2",
        text: "Spoken follow-up.",
        expanded: "Spoken follow-up.",
        origin: "voice",
        spoken: {
          requestId: "req-2",
          callerMayNotKnow: true,
          prepareAtRest: () => {},
          abortAtRest: () => {},
          onWithdrawn: () => {
            withdrawnCount += 1;
          },
        },
      });

      expect(helpers.popAllQueued()).toBe("typed follow-up");
      expect(withdrawnCount).toBe(2);
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (session.records.filter((record) => record.type === "injection_dequeued").length >= 3) {
          break;
        }
        await Bun.sleep(5);
      }
      const withdrawn = session.records.filter((record) => record.type === "injection_dequeued");
      expect(withdrawn.map((record) => record.queueId)).toContain("q-spoken-1");
      expect(withdrawn.map((record) => record.queueId)).toContain("q-spoken-2");
    } finally {
      queueActions.clear();
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    }
  });
});
