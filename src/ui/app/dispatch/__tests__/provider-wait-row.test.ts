import { expect, it, setSystemTime } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { Agent } from "@/engine/queue/index.ts";
import { Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { currentWait } from "@/engine/transport/waiting.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import { queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { getTranscriptEntries, transcriptStore } from "@/store/transcript/index.ts";
import {
  handleSlashRef,
  recordPanelCommitRef,
  runSubmittedTurnRef,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createStringViewSubmit } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { StringViewProgress } from "@/ui/chrome/string-view-progress.ts";

registerAllProviders();

it("keeps the ordinary working row through a long silent wait and an interrupt adds nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-wait-row-"));
  const previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  const originalProvider = providers.get("xai");
  const session = new Session("provider-wait-row", root);
  const broker = new Broker(
    {
      provider: "xai",
      model: "grok-4.7",
      effort: "high",
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    },
    {
      findModel: () => ({ provider: "xai" }),
      effortLevelsForModel: () => ["high"],
      defaultEffortForModel: () => "high",
      defaultModelForProvider: () => "grok-4.7",
    },
  );
  const agent = new Agent({ session, broker, config: { ...DEFAULT_CONFIG, memoryRecall: false } });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  providers.register({
    ...originalProvider,
    translateRequest: () => ({}),
    startStreamAttempt: (ctx) => ({
      abort: () => {},
      events: (async function* () {
        entered();
        await new Promise<void>((resolve) =>
          ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("aborted");
      })(),
    }),
  });
  const previousRefs = {
    run: runSubmittedTurnRef.current,
    slash: handleSlashRef.current,
    submit: submitPromptRef.current,
    panel: recordPanelCommitRef.current,
  };
  transcriptStore.setState(() => ({ entries: [] }));
  queueActions.clear();
  setPromptText("");
  sessionTitleActions.setAttempted(true);
  const ui = createStringViewSubmit({ session, broker, agent, version: "fixture", exit: () => {} });
  const pending = runSubmittedTurnRef.current("A question the provider is slow to answer");
  try {
    await started;
    setSystemTime(new Date(Date.now() + 10_000));
    await Bun.sleep(1_100);
    expect(currentWait(session.id)?.phase).toBe("awaiting_response");
    const row = new StringViewProgress().render(160).map(stripAnsi).join("\n");
    expect(row).toMatch(/… \(1\ds/);
    expect(row).not.toContain("Waiting for");
    expect(row).not.toContain("Retrying");

    expect(ui.cancel()).toBe(true);
    await pending;
    const transcript = getTranscriptEntries().map((entry) => entry.text ?? "");
    expect(transcript.some((text) => text.includes("Interrupted after"))).toBe(false);
    expect(
      session.records.some(
        (record) =>
          record.type === "attachment" &&
          JSON.stringify(record.attachment).includes("Interrupted after"),
      ),
    ).toBe(false);
  } finally {
    setSystemTime();
    ui.cancel();
    await pending;
    ui.dispose();
    setActivePasteStore(null);
    providers.register(originalProvider);
    runSubmittedTurnRef.current = previousRefs.run;
    handleSlashRef.current = previousRefs.slash;
    submitPromptRef.current = previousRefs.submit;
    recordPanelCommitRef.current = previousRefs.panel;
    await enqueueWrite(sessionPathForCwd(root, session.id), async () => {});
    broker.release();
    queueActions.clear();
    setPromptText("");
    sessionTitleActions.setAttempted(false);
    if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
    removeScratch(root);
  }
});
