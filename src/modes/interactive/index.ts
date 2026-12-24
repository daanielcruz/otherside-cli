import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { startCronScheduler, stopCronScheduler } from "@/engine/background/cron/scheduler.ts";
import { setTaskOutputSession } from "@/engine/background/tasks/output-files.ts";
import { startSharedOutputPoller } from "@/engine/background/tasks/output-poller.ts";
import type { Agent } from "@/engine/queue/index.ts";
import {
  finalizeSession,
  heldSessionText,
  type loadSessionForResume,
  type Session,
  sessionFarewell,
} from "@/engine/session/index.ts";
import type { loadConfig } from "@/kernel/config/config.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { claimInterrupt } from "@/kernel/std/proc/interrupt-claim.ts";
import {
  requestProcessExit,
  setShutdownFarewell,
  shutdown,
} from "@/kernel/std/proc/process-shutdown.ts";
import { installWatchdogCaptureHooks } from "@/kernel/std/stream/debug-capture.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { submitMcpFailuresNotice } from "@/store/app-store/right-region-notices.ts";
import { bootSubscribers } from "@/store/subscribers/index.ts";
import { runningRef } from "@/store/turn-run/index.ts";
import {
  emitTerminalProgress,
  OSC,
  oscWithStringTerminator,
  registerTerminalRecovery,
  startEventLoopMonitor,
} from "@/terminal-runtime";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { fireSessionStartHooks } from "./start-folder-trust.ts";

/** One blank row above a restored transcript so it is not glued to the shell. */
const RESUMED_BOOT_MARGIN = [""] as const;

/** Fresh banner already clears the shell; only an empty (resumed) prelude needs a gap. */
export function applyBootPreludeMargin(rows: readonly string[]): readonly string[] {
  return rows.length === 0 ? RESUMED_BOOT_MARGIN : rows;
}

/**
 * Boot-time problems the user has to fix in their own files (an agent that would
 * not parse, an MCP server that would not connect) land as system rows in the
 * live transcript — the only startup surface that survives the first repaint.
 */
async function appendStartupNotices(texts: readonly string[]): Promise<void> {
  if (texts.length === 0) return;
  const { transcriptActions } = await import("@/store/transcript/index.ts");
  const { nextTranscriptId } = await import("@/store/turn-tracking/index.ts");
  transcriptActions.update((entries) => [
    ...entries,
    ...texts.map((text) => ({
      id: nextTranscriptId("startup_notice"),
      kind: "system" as const,
      text,
      isError: true,
    })),
  ]);
}

export async function runInteractiveEntrypoint(args: {
  agent: Agent;
  broker: Broker;
  session: Session;
  cfg: Awaited<ReturnType<typeof loadConfig>>;
  /** The session starts on a provider it cannot use until someone signs in to it. */
  startsSignedOut: boolean;
  /** The provider the session starts on is the one this launch's flags named. */
  providerNamedAtLaunch: boolean;
  /** Fully-typed tail only — projection input is capped here (not full records). */
  resumeTailRecords: Awaited<ReturnType<typeof loadSessionForResume>>["tailRecords"];
  /** Agent files the corpus load skipped; the counts alone never say so. */
  agentFailures?: readonly string[];
  /** The start folder is not trusted: ask first, and start the session only on a yes. */
  folderTrustAtStart: { sessionSource: "startup" | "resume" } | null;
}): Promise<void> {
  const {
    agent,
    broker,
    session,
    cfg,
    startsSignedOut,
    providerNamedAtLaunch,
    resumeTailRecords,
    agentFailures,
    folderTrustAtStart,
  } = args;

  if (process.stdout.isTTY) {
    process.stdout.write(oscWithStringTerminator(OSC.SET_TITLE_AND_ICON, "Otherside CLI"));
    registerTerminalRecovery();
    emitTerminalProgress("completed");
  }

  startEventLoopMonitor();
  installWatchdogCaptureHooks();
  startSharedOutputPoller();
  const disposeSubscribers = bootSubscribers({ agent, broker });
  let inlineController: {
    finished: () => Promise<void>;
    repaint: () => void;
    redraw: () => void;
    close: () => void;
  };
  // Leaving is a teardown, not a kill: it has to reach the session-end hooks, the
  // session file and the resume hint that follow the render loop. Before anything is
  // mounted there is no teardown to run, so until then the only honest answer is to stop.
  let leaveSession = (): void => {
    void requestProcessExit(0);
  };
  const { openStringView } = await import(
    "@/terminal-runtime/string-view/host/string-view-host.ts"
  );
  const { buildStringViewRoot } = await import("@/ui/app/string-view-root.ts");
  const { createStringViewSubmit } = await import("@/ui/app/dispatch/string-view-dispatch.ts");
  const turnDispatch = createStringViewSubmit({
    session,
    broker,
    agent,
    version: OTHERSIDE_VERSION,
    exit: () => leaveSession(),
  });
  const { setExitHintArmed } = await import("@/store/exit-hint/index.ts");
  const { createWelcomePrelude } = await import("@/ui/chrome/string-view-welcome.ts");
  const { activateStringViewUsage } = await import("@/ui/app/usage/string-view-usage.ts");
  const initialTranscript = sessionRecordsToTranscript(resumeTailRecords);
  // A session that boots with messages on screen is resumed: its title is
  // settled (or deliberately absent) and must not regenerate off whatever
  // prompt happens to come next.
  if (initialTranscript.length > 0) {
    const { sessionTitleActions } = await import("@/store/index.ts");
    const { seedResumedSessionTitle } = await import("@/engine/session/title/store.ts");
    const forSessionId = session.id;
    seedResumedSessionTitle(sessionTitleActions, forSessionId, () => session.id === forSessionId);
  }
  const stringViewRoot = buildStringViewRoot(cfg, turnDispatch, initialTranscript, {
    promptOpensLater: true,
  });
  // Built after the root seeds the transcript so it reads the settled emptiness: a
  // fresh session gets the banner, a resumed one gets a one-row shell margin.
  const welcomePrelude = createWelcomePrelude(OTHERSIDE_VERSION);
  const prelude = (width: number) => applyBootPreludeMargin(welcomePrelude(width));
  // Seed resume context (% used) + publish the derived token counter / notices.
  // Must run after the root is built so the status line's first paint sees seed.
  const deactivateUsage = activateStringViewUsage({
    session,
    broker,
    initialTranscript,
  });
  const { startTranscriptWriterSubscriber } = await import(
    "@/store/subscribers/transcript-writer.ts"
  );
  const stopTranscriptWriter = startTranscriptWriterSubscriber(session);
  // Live binding reloads: the file was read at boot, and this keeps it matching
  // while the session runs plus says once when something in it was refused.
  const { watchBindingFile } = await import("@/ui/keys/binding-watch.ts");
  const stopBindingWatch = watchBindingFile();
  const { activateStringViewRemoteSync } = await import(
    "@/ui/app/remote/string-view-remote-sync.ts"
  );
  const deactivateRemoteSync = activateStringViewRemoteSync({ session, broker });
  const { startWindowCaption } = await import("@/ui/chrome/window-caption.ts");
  const stopWindowCaption = startWindowCaption();
  // Focus-gain clipboard hint: only when the live route can accept images.
  const { readsImages } = await import("@/engine/queue/turn/input.ts");
  const { createClipboardAttentionProbe } = await import(
    "@/ui/input/paste/clipboard-image-hint.ts"
  );
  const clipboardImageProbe = createClipboardAttentionProbe(() => readsImages(broker.read(), cfg));
  const { reportWindowAttention } = await import("@/store/window-attention/index.ts");
  const { confirmExit } = await import("@/ui/panels/exit/string-view.ts");
  inlineController = openStringView(stringViewRoot, {
    confirmInterruptExit: true,
    onExitHintChange: setExitHintArmed,
    onExitRequest: () => {
      void confirmExit("description").then((leave) => {
        if (leave) leaveSession();
      });
    },
    prelude,
    onWindowAttention: (active) => {
      reportWindowAttention(active);
      clipboardImageProbe(active);
    },
  });
  leaveSession = () => inlineController.close();
  let sessionConfig = cfg;
  // After the view opens: a question opened earlier would sit under the prompt's focus.
  const { askStartupQuestions } = await import("./startup-questions.ts");
  const startup = await askStartupQuestions(
    {
      agent,
      turnDispatch,
      cfg,
      cwd: session.cwd,
      provider: broker.read().provider,
      startsSignedOut,
      providerNamedAtLaunch,
      asksFolderTrust: folderTrustAtStart !== null,
    },
    inlineController.finished(),
  );
  if (!startup.started) {
    inlineController.close();
    await requestProcessExit(startup.exitStatus);
    return;
  }
  stringViewRoot.openPrompt();
  await appendStartupNotices(startup.notices);
  if (startup.folderLoaded !== null && folderTrustAtStart !== null) {
    sessionConfig = await startup.folderLoaded;
    await fireSessionStartHooks(sessionConfig, session, folderTrustAtStart.sessionSource);
  }
  const { setSurfaceRedraw } = await import("@/ui/app/redraw.ts");
  setSurfaceRedraw(() => inlineController.redraw());
  const { activateStringViewBackgroundCompletions } = await import(
    "@/ui/app/dispatch/string-view-background-completions.ts"
  );
  const deactivateBackgroundCompletions = activateStringViewBackgroundCompletions({
    session,
    requestRepaint: inlineController.repaint,
    requestBackgroundResume: turnDispatch.requestBackgroundResume,
  });
  // Started once a queued auto-turn can wake the session: a saved task missed while
  // otherside was closed is raised as soon as the scheduler starts. A compaction or
  // a skill fork holds fires back just like a turn does.
  startCronScheduler({ isBusy: () => runningRef.current });
  const { claimSession, recordSessionSignIns, releaseSession, isSessionAlive } = await import(
    "@/engine/session/registry.ts"
  );
  // A resumed session was claimed before it loaded; this renews that claim or takes a fresh one.
  const claim = claimSession({
    sessionId: session.id,
    cwd: session.cwd,
    client: "terminal",
    clientName: null,
  });
  if (claim.claimed) {
    const { letGoOfRemovedSignIns } = await import("@/engine/session/released-sign-ins.ts");
    await letGoOfRemovedSignIns(session, broker);
    recordSessionSignIns(session.id, session.signIns);
  }
  if (!claim.claimed) await appendStartupNotices([heldSessionText(session.id, claim.holder)]);
  // Reclaim paste-image caches from sessions that no longer exist, off the render path.
  const { cleanupStaleImageCaches } = await import("@/kernel/storage/paste-image-cache.ts");
  cleanupStaleImageCaches(session.id, isSessionAlive);
  // The goal indicator, resume-id, and task artifact routing resolve the active
  // session through getActiveSessionId(); populate it on the interactive path.
  setTaskOutputSession({ sessionId: session.id, cwd: session.cwd });
  await appendStartupNotices(agentFailures ?? []);
  void import("@/kernel/mcp/index.ts").then(({ mcpStartupNotices }) =>
    mcpStartupNotices(process.cwd())
      .then(async ({ notices, failedCount }) => {
        submitMcpFailuresNotice(failedCount);
        await appendStartupNotices(notices);
      })
      .catch(() => {}),
  );
  void import("@/engine/plugins/official-marketplace-startup.ts")
    .then(({ installOfficialMarketplaceOnStartup }) => installOfficialMarketplaceOnStartup())
    .catch(() => {});
  if (process.stdout.isTTY) {
    setShutdownFarewell(() => {
      // A signal ends the process with the view still open: nothing may paint over the line.
      inlineController.close();
      return sessionFarewell(session);
    });
  }
  try {
    await inlineController.finished();
  } finally {
    // The keyboard is back in line mode, so a Ctrl+C pressed while teardown runs
    // arrives as SIGINT and cuts the teardown short.
    claimInterrupt(() => void requestProcessExit(130));
    await shutdown();
    turnDispatch.dispose();
    disposeSubscribers();
    stopCronScheduler();
    deactivateBackgroundCompletions();
    deactivateUsage();
    stopTranscriptWriter();
    stopBindingWatch();
    deactivateRemoteSync();
    stopWindowCaption();
    releaseSession(session.id);
  }
  // The conversation is settled before the hooks run, so an exit cut short in one loses nothing.
  await finalizeSession(session);
  await fireConfiguredHooks(sessionConfig, "sessionEnd", {
    kind: "sessionEnd",
    ctx: { sessionId: session.id, cwd: session.cwd, reason: "prompt_input_exit" },
  });
  await requestProcessExit(0);
}
