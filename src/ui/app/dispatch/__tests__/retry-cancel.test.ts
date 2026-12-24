import { expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleForkMessages } from "@/engine/background/subagents/fork/builder.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { Agent } from "@/engine/queue/index.ts";
import { INTERRUPT_MARKER, INTERRUPT_MESSAGE } from "@/engine/queue/runtime/interruption-text.ts";
import { openTurnPrompt } from "@/engine/queue/runtime/turn/turn-opening.ts";
import { appendRecord, loadSessionForResume, Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { getPromptText, setPromptText } from "@/store/prompt/index.ts";
import { queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { getTranscriptEntries, transcriptStore } from "@/store/transcript/index.ts";
import {
  compactRunningRef,
  handleSlashRef,
  recordPanelCommitRef,
  runSubmittedTurnRef,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import { createStringViewSubmit } from "@/ui/app/dispatch/string-view-dispatch.ts";

registerAllProviders();
for (const guard of [
  "empty",
  "thinking",
  "draft",
  "newer",
  "queued",
  "view",
  "output",
  "programmatic",
  "late-draft",
  "late-queue",
  "late-view",
  "late-session",
  "terminal",
  "visible-error",
  "compact",
  "tool",
  "hidden",
  "notification",
  "batch",
] as const) {
  it.each(["initial", "retry"])(`cancels the %s request: ${guard}`, async (phase) => {
    const root = mkdtempSync(join(tmpdir(), "cancel-input-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    const session = new Session("cancel-input", root);
    const path = sessionPathForCwd(root, session.id);
    const broker = new Broker(
      {
        provider: "anthropic",
        model: "claude-opus-5-5",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      },
      {
        findModel: () => ({ provider: "anthropic" }),
        effortLevelsForModel: () => ["high"],
        defaultEffortForModel: () => "high",
        defaultModelForProvider: () => "claude-opus-5-5",
      },
    );
    const agent = new Agent({
      session,
      broker,
      config: { ...DEFAULT_CONFIG, memoryRecall: false },
    });
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    agent.runTurn = async function* (userInput, directive) {
      calls += 1;
      openTurnPrompt({
        host: agent,
        userInput,
        directive,
        turnStartPushedMessages: false,
        abortSignal: new AbortController().signal,
      });
      yield { kind: "turn_start", turn: 1 };
      if (calls > 1) return;
      if (guard === "output") yield { kind: "text_delta", text: "meaningful reply" };
      if (guard === "tool") {
        const call = { id: "fixture-call", name: "Read", input: { file_path: "fixture" } };
        session.messages.push({ role: "assistant", content: [{ type: "tool_use", ...call }] });
        yield { kind: "tool_call_complete", ...call };
      }
      if (phase === "retry")
        yield {
          kind: "retry_status",
          attempt: 4,
          maxAttempts: 10,
          delayMs: 32000,
          reason: "fixture unavailable",
          status: 500,
          message: "fixture unavailable",
        };
      if (guard === "terminal") yield { kind: "error", error: "fixture rejected" };
      entered();
      await gate;
    };
    transcriptStore.setState(() => ({ entries: [] }));
    setPromptText("");
    queueActions.clear();
    sessionTitleActions.setAttempted(true);
    const previousRefs = {
      run: runSubmittedTurnRef.current,
      slash: handleSlashRef.current,
      submit: submitPromptRef.current,
      panel: recordPanelCommitRef.current,
    };
    const ui = createStringViewSubmit({
      session,
      broker,
      agent,
      version: "fixture",
      exit: () => {},
    });
    try {
      if (guard === "hidden" || guard === "notification") {
        const previousInput = {
          type: "user_message" as const,
          uuid: "older-input",
          ts: new Date().toISOString(),
          content: "older visible input",
          submissionId: "older",
        };
        await appendRecord(session, previousInput);
        session.messages.push(...sessionRecordsToMessages(session.records));
        transcriptStore.setState(() => ({
          entries: [
            {
              id: "older-row",
              kind: "user",
              text: previousInput.content,
              anchor: previousInput.uuid,
            },
          ],
        }));
      }
      if (guard === "notification") {
        agent.injections.push("<task-notification>fixture completed</task-notification>");
      }
      const pending = runSubmittedTurnRef.current(
        guard === "notification" ? "" : "cancelled prompt",
        {
          suppressUserTranscript: guard === "hidden",
          ...(guard === "batch" && {
            queuedEntries: ["batch first", "batch second"].map((text) => ({
              id: text,
              text,
              expanded: text,
            })),
          }),
        },
      );
      await ready;
      if (guard === "thinking") {
        await appendRecord(session, {
          type: "assistant_message",
          ts: new Date().toISOString(),
          content: "",
          thinking: "fixture partial thinking",
        });
        session.messages.push({
          role: "assistant",
          content: [{ type: "thinking", text: "fixture partial thinking" }],
        });
        await appendRecord(session, {
          type: "user_message",
          ts: new Date().toISOString(),
          content: "fixture cancelled meta",
          isMeta: true,
          modelOnly: true,
        });
        session.messages.push({
          role: "user",
          content: [{ type: "text", text: "fixture cancelled meta" }],
        });
      }
      if (guard === "visible-error") {
        if (getTranscriptEntries().at(-1)?.kind !== "user") {
          await new Promise<void>((resolve) => {
            const unsubscribe = transcriptStore.subscribe(() => {
              if (getTranscriptEntries().at(-1)?.kind !== "user") return;
              unsubscribe();
              resolve();
            });
          });
        }
        transcriptStore.setState(({ entries }) => ({
          entries: [...entries, { id: "failure", kind: "system", text: "failed", isError: true }],
        }));
      }
      if (guard === "draft") setPromptText("keep my draft");
      if (guard === "view") dispatch({ type: "view/setViewingAgent", id: "fixture-agent" });
      if (guard === "queued")
        queueActions.push({ id: "queued", text: "/fixture-command", expanded: "/fixture-command" });
      if (guard === "compact") compactRunningRef.current = true;
      if (guard === "programmatic") {
        queueActions.push({ id: "next", text: "next prompt", expanded: "next prompt" });
        expect(ui.sendQueuedNow()).toBe(true);
        expect(agent.cancelled).toBe(true);
      } else expect(ui.cancel()).toBe(true);
      if (guard === "thinking") {
        // Let the marker reach disk before settlement; the empty case settles immediately.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await enqueueWrite(path, async () => {});
        expect(session.records.at(-1)).toMatchObject({
          type: "user_message",
          content: INTERRUPT_MARKER,
        });
      }
      if (guard === "newer") await runSubmittedTurnRef.current("newer prompt");
      if (guard === "late-session") session.id = "other-session";
      if (guard === "late-draft") setPromptText("keep my draft");
      if (guard === "late-view") dispatch({ type: "view/setViewingAgent", id: "fixture-agent" });
      if (guard === "late-queue")
        queueActions.push({ id: "queued", text: "/fixture-command", expanded: "/fixture-command" });
      release();
      await pending;
      if (guard === "empty" || guard === "thinking" || guard === "batch") {
        expect(getPromptText()).toBe(
          guard === "batch" ? "batch first\nbatch second" : "cancelled prompt",
        );
        expect(getTranscriptEntries().filter((row) => row.kind === "user")).toEqual([]);
        expect(getTranscriptEntries().some((row) => row.text === INTERRUPT_MESSAGE)).toBe(false);
        expect(session.records.some((record) => record.type === "user_message")).toBe(false);
        expect(session.messages).toEqual([]);
        expect(assembleForkMessages("fixture task", session.messages)).toHaveLength(1);
        await enqueueWrite(path, async () => {});
        const cancelled = await loadSessionForResume(session.id, root);
        expect(sessionRecordsToMessages(cancelled.records)).toEqual([]);
        setPromptText("");
        await runSubmittedTurnRef.current("next prompt");
        expect(session.messages.map((message) => message.content)).toEqual([
          [{ type: "text", text: "next prompt" }],
        ]);
        await enqueueWrite(path, async () => {});
        const loaded = await loadSessionForResume(session.id, root);
        expect(JSON.stringify(loaded.records)).not.toContain("fixture cancelled meta");
        expect(JSON.stringify(loaded.records)).not.toContain("fixture partial thinking");
        expect(sessionRecordsToMessages(loaded.records)).toEqual(session.messages);
      } else {
        expect(getPromptText()).toBe(
          guard === "draft" || guard === "late-draft" ? "keep my draft" : "",
        );
        if (guard === "visible-error")
          expect(getTranscriptEntries().some((row) => row.id === "failure")).toBe(true);
        if (["draft", "late-draft", "late-queue", "late-view"].includes(guard)) {
          expect(
            getTranscriptEntries().filter((row) => row.text === INTERRUPT_MESSAGE),
          ).toHaveLength(1);
          const interrupted = [
            [{ type: "text" as const, text: "cancelled prompt" }],
            [{ type: "text" as const, text: INTERRUPT_MARKER }],
          ];
          expect(session.messages.slice(0, 2).map((message) => message.content)).toEqual(
            interrupted,
          );
          const fork = assembleForkMessages("fixture task", session.messages);
          expect(fork.slice(0, 2).map((message) => message.content)).toEqual(interrupted);
          await enqueueWrite(path, async () => {});
          const loaded = await loadSessionForResume(session.id, root);
          const replay = sessionRecordsToMessages(loaded.records);
          expect(replay.slice(0, 2).map((message) => message.content)).toEqual(interrupted);
        }
        if (guard === "programmatic")
          expect(JSON.stringify(session.messages)).not.toContain(INTERRUPT_MARKER);
        if (guard === "newer") expect(JSON.stringify(session.records)).toContain("newer prompt");
        if (guard === "hidden" || guard === "notification") {
          expect(getTranscriptEntries().some((row) => row.id === "older-row")).toBe(true);
          expect(JSON.stringify(session.messages)).toContain("older visible input");
          expect(JSON.stringify(session.records)).toContain("older visible input");
        }
        if (guard !== "notification")
          expect(JSON.stringify(session.records)).toContain("cancelled prompt");
        if (guard === "terminal")
          expect(getTranscriptEntries().some((row) => row.kind === "api_error")).toBe(true);
      }
    } finally {
      release();
      ui.dispose();
      runSubmittedTurnRef.current = previousRefs.run;
      handleSlashRef.current = previousRefs.slash;
      submitPromptRef.current = previousRefs.submit;
      recordPanelCommitRef.current = previousRefs.panel;
      compactRunningRef.current = false;
      await enqueueWrite(path, async () => {});
      agent.dispose();
      broker.release();
      queueActions.clear();
      setPromptText("");
      dispatch({ type: "view/setViewingAgent", id: null });
      sessionTitleActions.setAttempted(false);
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
}
