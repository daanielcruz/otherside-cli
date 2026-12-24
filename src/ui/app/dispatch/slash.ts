import { slashCommandName, dispatch as slashDispatch } from "@/commands/dispatch.ts";
import { pairedDevicePanelRefusal, terminalPanelCommand } from "@/commands/panel.ts";
import { clearLastUsage } from "@/engine/session/compact/last-usage.ts";
import { estimatedMainContext } from "@/engine/session/usage/main-context.ts";
import { emptyTokenTotals } from "@/engine/session/usage/provider.ts";
import {
  contextSnapshotWithEstimates,
  contextUsageTotal,
} from "@/engine/session/usage/snapshot.ts";
import { dispatch, overlayStack } from "@/store/index.ts";
import { addLiveOutputTokens, setLiveOutputTokens } from "@/store/live-tokens/index.ts";
import { isOverlayName } from "@/store/overlay-stack/index.ts";
import type { HandleSlash } from "@/store/turn-run/index.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";
import { compactDoneText } from "@/ui/app/status-text.ts";

export function createHandleSlash(
  deps: DispatchLoopDeps,
  requestBackgroundResume: () => void,
): HandleSlash {
  const {
    session,
    broker,
    agent,
    version,
    exit,
    mainLastContext,
    turnGuard,
    turnLifecycle,
    clearTranscript,
    applySlashResult,
    enterBtwMode,
    reopenBtwMode,
    slashLifecycle,
    setTranscript,
    setMainTokenTotals,
    setMainLastContext,
    setProgressInputTokens,
    setProgressStartedAt,
    setConfigInitialTab,
    setLoginInitialProvider,
    pushQueued,
  } = deps;

  const handleSlash: HandleSlash = (rawText, reservation, origin) => {
    const text = rawText.trim();
    const commandName = slashCommandName(text);
    if (commandName === null) return false;
    // A panel opened for a paired device would sit on this screen, unseen by
    // whoever sent the command; they get a row saying so instead.
    const panelCommand = origin === "paired-device" ? terminalPanelCommand(text) : null;
    if (panelCommand) {
      void applySlashResult(pairedDevicePanelRefusal(panelCommand), text);
      return true;
    }
    const isCompact = commandName === "compact";
    // Hold the TurnGuard for the compact's whole run: without
    // this a concurrent /compact, or a real turn dispatched while one is still
    // running, races it instead of being rejected/queued. begin() returning null
    // means a turn is already live — queue the compact rather than clobber it;
    // it runs (and begins the guard itself) once that turn's finally promotes
    // the queue.
    let compactGeneration: number | null = null;
    if (isCompact) {
      compactGeneration = turnGuard.begin(reservation);
      if (compactGeneration === null) {
        pushQueued(text);
        return true;
      }
      dispatch({ type: "view/setTurnVerb", verb: "Compacting conversation" });
      turnLifecycle.beginTurn("compact", { startedAt: Date.now() });
    }
    void (async () => {
      let result: Awaited<ReturnType<typeof slashDispatch>>;
      try {
        result = await slashDispatch(text, {
          directTerminalInput: origin === undefined && reservation === undefined,
          broker,
          // The agent holds the config in force; a directory move replaces it.
          config: agent.deps.config,
          session,
          agent,
          version,
          exit,
          lifecycle: slashLifecycle,
          clearTranscript,
          onCompactRetry: (attempt, maxAttempts, delayMs, reason) => {
            dispatch({
              type: "view/setRetryStatus",
              status: {
                attempt,
                maxAttempts,
                delayMs,
                startedAt: Date.now(),
                reason,
              },
            });
          },
          onCompactRetrySettled: () => {
            dispatch({ type: "view/setRetryStatus", status: null });
          },
          onCompactStart: () => {
            dispatch({
              type: "view/setTurnVerb",
              verb: "Compacting conversation",
            });
            setProgressStartedAt(Date.now());
            setLiveOutputTokens(0);
          },
          onCompactProgress: (charsDelta) => {
            addLiveOutputTokens(Math.round(charsDelta / 4));
          },
          onCompactDone: (info) => {
            dispatch({ type: "view/setRetryStatus", status: null });
            setMainTokenTotals(emptyTokenTotals());
            if (info.mode !== "failed") {
              clearLastUsage();
              setMainLastContext(estimatedMainContext(session.messages, broker.read()));
            }
            setProgressInputTokens(0);
            setLiveOutputTokens(0);
            const text = compactDoneText(info);
            setTranscript((t) => [
              ...t,
              {
                id: `compact_done_${session.eventSeq}_${t.length}`,
                kind: "compaction",
                text,
                muted: true,
                ...(info.mode === "failed" ? { isError: true } : {}),
                ...(info.restoredFiles && info.restoredFiles.length > 0
                  ? { filesRead: info.restoredFiles }
                  : {}),
              },
            ]);
          },
          onCompactSucceeded: () => {},
          openOverlay: (name, initialTab) => {
            if (!isOverlayName(name)) return;
            if (name === "config") {
              setConfigInitialTab(
                initialTab === "details" || initialTab === "config" ? initialTab : undefined,
              );
            } else {
              setConfigInitialTab(undefined);
            }
            setLoginInitialProvider(undefined);
            overlayStack.open(name);
          },
          enterBtwMode: (question: string) => {
            enterBtwMode(question);
          },
          ...(reopenBtwMode ? { reopenBtwMode } : {}),
          getServerInputTokens: () => {
            const base = contextUsageTotal(mainLastContext) ?? 0;
            return (
              contextSnapshotWithEstimates(mainLastContext, {
                ...broker.read(),
                messages: session.messages,
              }) ?? (base > 0 ? base + mainLastContext.outputTokens : 0)
            );
          },
        });
      } finally {
        if (isCompact) {
          // false means an Esc aborted the compact (agent.cancel() already
          // aborted the request) — no special handling needed, settle() just
          // reports whether this run still owns the guard.
          turnGuard.settle(compactGeneration!);
          turnLifecycle.endTurn("compact");
          requestBackgroundResume();
        }
      }
      await applySlashResult(result, text);
    })();
    return true;
  };

  return handleSlash;
}
