import { expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { Agent } from "@/engine/queue/index.ts";
import { Session, type UserMessageRecord } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { getActivePasteStore, setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { getPromptText, setPromptText } from "@/store/prompt/index.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { getTranscriptEntries, transcriptStore } from "@/store/transcript/index.ts";
import {
  generatorActiveRef,
  handleSlashRef,
  recordPanelCommitRef,
  runSubmittedTurnRef,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import { createStringViewSubmit } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { StringViewProgress } from "@/ui/chrome/string-view-progress.ts";
import { StringViewQueue } from "@/ui/chrome/string-view-queue.ts";

registerAllProviders();

for (const phase of ["image", "main"] as const) {
  for (const outcome of ["recover", "exhaust", "cancel", "tool"] as const) {
    if (phase === "image" && outcome === "tool") continue;
    it(`keeps ${phase} retries visible and delivers waiting input once on ${outcome}`, async () => {
      const root = mkdtempSync(join(tmpdir(), "retry-input-"));
      const previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = root;
      const originalProvider = providers.get("xai");
      const session = new Session("retry-input", root);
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
      const agent = new Agent({
        session,
        broker,
        config: { ...DEFAULT_CONFIG, memoryRecall: false },
      });
      const requests: Message[][] = [];
      let attempts = 0;
      let toolDispatched = false;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      providers.register({
        ...originalProvider,
        translateRequest: (_ctx, messages) => {
          requests.push(messages);
          return {};
        },
        retryBudget: () => ({ maxAttempts: 3, maxElapsedMs: 10_000 }),
        recoverableError: () => ({ kind: "retry", delayMs: 100, maxAttempts: 3 }),
        startStreamAttempt: (ctx) => ({
          abort: () => {},
          events: (async function* () {
            const parsingImage = ctx.sessionId.includes("/parse-image-");
            if (parsingImage === (phase === "image")) {
              attempts += 1;
              entered();
              if (attempts === 2) {
                await Promise.race([
                  gate,
                  new Promise<void>((resolve) =>
                    ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
                  ),
                ]);
              }
              if (attempts <= 2 || (outcome === "exhaust" && attempts === 3)) {
                throw Object.assign(new Error("getaddrinfo ENOTFOUND fixture.invalid"), {
                  code: "ENOTFOUND",
                });
              }
            }
            yield { kind: "message_start" as const, id: "fixture" };
            yield { kind: "text_delta" as const, text: "Local response." };
            yield { kind: "usage" as const, inputTokens: 100, outputTokens: 5 };
            if (outcome === "tool" && !parsingImage && !toolDispatched) {
              toolDispatched = true;
              yield {
                kind: "tool_call_complete" as const,
                id: "fixture-read",
                name: "Read",
                input: { file_path: join(root, "missing.txt") },
              };
              yield { kind: "message_stop" as const, stop_reason: "tool_calls" };
              return;
            }
            yield { kind: "message_stop" as const, stop_reason: "end_turn" };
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
      const ui = createStringViewSubmit({
        session,
        broker,
        agent,
        version: "fixture",
        exit: () => {},
      });
      const store = getActivePasteStore();
      if (!store) throw new Error("paste store missing");
      const { placeholder } = store.add({
        type: "image",
        content: "Zml4dHVyZQ==",
        mediaType: "image/png",
      });
      const initial = `${placeholder} first image`;
      const pending = runSubmittedTurnRef.current(initial);
      try {
        await started;
        await Bun.sleep(20);
        expect(
          getTranscriptEntries().some((row) => row.kind === "user" && row.text === initial),
        ).toBe(true);
        expect(generatorActiveRef.current).toBe(true);
        expect(new StringViewProgress().render(160).join("\n")).toContain("Retrying in");
        expect(attempts).toBe(1);
        if (outcome === "cancel") {
          release();
          for (let i = 0; i < 100 && !appStore.getState().view.retryStatus; i += 1)
            await Bun.sleep(1);
          expect(appStore.getState().view.retryStatus).not.toBeNull();
          expect(ui.cancel()).toBe(true);
          await pending;
          expect(getPromptText()).toBe(initial);
          expect(getTranscriptEntries().some((row) => row.kind === "user")).toBe(false);
          expect(session.messages).toEqual([]);
          return;
        }
        ui.submit("second text");
        ui.submit(`${placeholder} third image`);
        ui.submit("fourth text");
        await Bun.sleep(1);
        expect(getQueueMessages().map((entry) => entry.expanded)).toEqual([
          "second text",
          `${placeholder} third image`,
          "fourth text",
        ]);
        const preview = new StringViewQueue().render(160).join("\n");
        expect(preview).toContain("second text");
        expect(preview).toContain(placeholder);
        expect(new StringViewProgress().render(160).join("\n")).toContain("Retrying in");
        expect(attempts).toBe(1);
        release();
        await pending;
        expect(getQueueMessages()).toHaveLength(0);
        const users = getTranscriptEntries().filter((row) => row.kind === "user");
        expect(users.map((row) => row.text)).toEqual([
          initial,
          "second text",
          `${placeholder} third image`,
          "fourth text",
        ]);
        expect(users.filter((row) => row.images?.length)).toHaveLength(2);
        const records = session.records.filter(
          (record): record is UserMessageRecord => record.type === "user_message" && !record.isMeta,
        );
        expect(records.map((record) => record.content)).toEqual(users.map((row) => row.text));
        expect(
          records.flatMap((record) => record.pastedImages ?? []).map((image) => image.data),
        ).toEqual(["Zml4dHVyZQ==", "Zml4dHVyZQ=="]);
        if (phase === "main" && outcome === "exhaust")
          expect(getTranscriptEntries().some((row) => row.kind === "api_error")).toBe(true);
        if (outcome === "tool") {
          expect(toolDispatched).toBe(true);
          expect(
            records[1]?.modelContent?.some(
              (block) => block.type === "text" && block.text.includes("while you were working"),
            ),
          ).toBe(true);
        }
        expect(attempts).toBeGreaterThanOrEqual(3);
        expect(
          requests.some((messages) =>
            messages.some((message) => message.content.some((block) => block.type === "image")),
          ),
        ).toBe(true);
        const finalInput =
          requests
            .at(-1)
            ?.flatMap((message) =>
              message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
            )
            .join("\n") ?? "";
        const prompts = ["first image", "second text", "third image", "fourth text"];
        const positions = prompts.map((prompt) => {
          expect(finalInput.split(prompt)).toHaveLength(2);
          return finalInput.indexOf(prompt);
        });
        expect(positions).toEqual([...positions].sort((a, b) => a - b));
        expect(generatorActiveRef.current).toBe(false);
      } finally {
        release();
        await pending;
        ui.dispose();
        // The dispatch installs its paste store process-wide; a later file must not number its images.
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
        dispatch({ type: "view/setRetryStatus", status: null });
        sessionTitleActions.setAttempted(false);
        if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
        removeScratch(root);
      }
    });
  }
}
