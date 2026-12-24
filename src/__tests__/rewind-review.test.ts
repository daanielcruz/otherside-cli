import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@/engine/queue/index.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { createRewindToTranscriptId, rewindConversation } from "@/engine/session/rewind.ts";
import * as rewrites from "@/engine/session/rewrite.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { findRewindCutIndex } from "@/ui/transcript/records/entry-builders.ts";

let root: string;
let config: string | undefined;
const agents: Agent[] = [];
const broker: BrokerHandle = {
  read: () => ({
    provider: "anthropic",
    model: "claude-sonnet-5",
    effort: "high",
    fastMode: false,
    permissionMode: "default",
    multiProvider: false,
  }),
  dispatch: () => {},
};
const ts = "2026-01-01T00:00:00.000Z";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rewind-review-"));
  config = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});
afterEach(() => {
  for (const agent of agents.splice(0)) agent.dispose();
  if (config === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = config;
  removeScratch(root);
});
function agentFor(session: Session): Agent {
  const agent = new Agent({ session, broker, config: DEFAULT_CONFIG });
  agents.push(agent);
  return agent;
}
function terminal(session: Session, entries: TranscriptEntry[]) {
  return createRewindToTranscriptId({
    session,
    broker,
    agent: agentFor(session),
    queueActions: { clear: () => {} },
    getRuntimeConfig: () => DEFAULT_CONFIG,
    setTranscript: () => {},
    setMainLastContext: () => {},
    setPromptText: () => {},
    pasteStoreRef: {
      current: {
        add: () => ({ id: 1, placeholder: "" }),
        get: () => undefined,
        list: () => [],
        clear: () => {},
      },
    },
    suppressBrokerPersistenceRef: { current: false },
    persistedSessionBrokerStateRef: { current: "" },
    pendingBrokerMetaRef: { current: null },
    overlayStack: { closeTop: () => {} },
    transcriptBatch: { flushNow: () => {} },
    getTranscriptEntries: () => entries,
    resetRenderSurface: () => {},
    findRewindCutIndex,
    estimateTokens: () => 0,
  });
}
async function settled(session: Session): Promise<void> {
  const path = sessionPathForCwd(root, session.id);
  await enqueueWrite(path, async () => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  await enqueueWrite(path, async () => {});
}

for (const verify of ["silence", "repair"])
  test(`terminal post-truncate failure retains ${verify}`, async () => {
    const session = new Session(crypto.randomUUID(), root);
    await appendRecord(session, { type: "user_message", ts, content: "kept" });
    const anchor = crypto.randomUUID();
    await appendRecord(session, { type: "user_message", ts, uuid: anchor, content: "cut" });
    const path = sessionPathForCwd(root, session.id);
    const open = files.open;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hook = spyOn(files, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === path && args[1] === "r+") {
        const truncate = handle.truncate;
        handle.truncate = async (size) => {
          entered.resolve();
          await release.promise;
          await truncate.call(handle, size);
          throw new Error("fixture truncate failure");
        };
      }
      return handle;
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const repair = spyOn(rewrites, "rewriteSession");
    try {
      terminal(session, [
        { id: "kept", kind: "user", text: "kept" },
        { id: "cut", kind: "user", text: "cut", anchor },
      ])("cut");
      await entered.promise;
      const appended = appendRecord(session, {
        type: "attachment",
        uuid: crypto.randomUUID(),
        ts,
        attachment: { type: "fixture", text: "kept completion" },
      });
      release.resolve();
      await appended;
      await settled(session);
      if (verify === "silence") expect(stderr).not.toHaveBeenCalled();
      else {
        expect(repair).toHaveBeenCalledWith(session);
        expect(readFileSync(path, "utf8")).toContain("kept completion");
        expect(JSON.stringify(session.records)).toContain("kept completion");
        const loaded = await loadSessionForResume(session.id, root);
        expect(loaded.chainHead).toBe(session.chain.headUuid);
        expect(loaded.records).toEqual(session.records);
      }
    } finally {
      hook.mockRestore();
      stderr.mockRestore();
      repair.mockRestore();
    }
  });

for (const place of ["older", "after", "folded"])
  test(`compaction anchor ${place} selects the same conversation cut on both surfaces`, async () => {
    const old = crypto.randomUUID();
    const current = crypto.randomUUID();
    const records: SessionRecord[] = [
      ...(place === "folded"
        ? []
        : [{ type: "user_message" as const, ts, uuid: old, content: "before compact" }]),
      {
        type: "compaction_mark",
        ts,
        uuid: crypto.randomUUID(),
        summary_ref: "fixture summary",
        trigger: "manual",
      },
      { type: "user_message", ts, uuid: current, content: "after compact" },
    ];
    const selected = place === "after" ? current : old;
    const interactive = new Session(crypto.randomUUID(), root);
    const headless = new Session(crypto.randomUUID(), root);
    for (const session of [interactive, headless]) {
      for (const record of records) await appendRecord(session, structuredClone(record));
      session.messages.push(...sessionRecordsToMessages(session.records));
    }
    const entries: TranscriptEntry[] = records.flatMap((record) =>
      record.type === "user_message"
        ? [
            {
              id: record.uuid!,
              kind: "user" as const,
              text: record.content,
              ...(record.uuid ? { anchor: record.uuid } : {}),
            },
          ]
        : [],
    );
    const before = JSON.stringify(headless.records);
    const outcome = await rewindConversation(
      { session: headless, broker, agent: agentFor(headless), runtimeConfig: DEFAULT_CONFIG },
      selected,
    );
    terminal(interactive, entries)(selected);
    await settled(interactive);
    if (place === "folded") {
      expect(outcome.committed).toBe(false);
      expect(JSON.stringify(headless.records)).toBe(before);
      expect(entries.some((entry) => entry.id === selected)).toBe(false);
    } else {
      expect(outcome.committed).toBe(true);
      expect(headless.records.map((record) => record.type)).toEqual(
        interactive.records.map((record) => record.type),
      );
      expect(headless.messages).toEqual(interactive.messages);
    }
  });
