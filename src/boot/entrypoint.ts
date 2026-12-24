import "@/engine/background/tasks/background.ts";
import "@/engine/background/workflows/runtime/store/store.ts";
import "@/engine/providers/usage-quota-snapshot.ts";
import "@/engine/queue/emit.ts";
import "@/engine/session/usage/limits.ts";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { watchAccountTrust } from "@/backend/app/account-access.ts";
import { retryAccountTrustRevocation } from "@/backend/app/account-trust-revocation.ts";
import { emitPushEvent } from "@/backend/index.ts";
import { currentUserId } from "@/backend/shared/auth.ts";
import {
  bindSessionOwner,
  migrateSessionOwners,
  pruneOrphanedSessionOwners,
} from "@/backend/shared/session-crypto.ts";
import { resolveStartupBroker, resolveStartupSignIns } from "@/boot/startup-broker.ts";
import { loadStartupConfig } from "@/boot/startup-config.ts";
import { resolveStartupResume } from "@/boot/startup-resume.ts";
import { buildResumedSession } from "@/boot/startup-session.ts";
import { applyStartupWorktree } from "@/boot/startup-worktree.ts";
import { maybeReexecWithAllocLever } from "@/devtools/memory/allocator.ts";
import { installGcCadence } from "@/devtools/memory/gc-cadence.ts";
import { installHeapDumpTrigger } from "@/devtools/memory/heap-dump.ts";
import { sessionHasCredential } from "@/engine/accounts/session-sign-in.ts";
import { refreshBedrockCatalog } from "@/engine/providers/aws-bedrock/catalog.ts";
import { refreshGoogleCloudCatalog } from "@/engine/providers/google-cloud/catalog.ts";
import { holdTranscriptUntilFirstTurn } from "@/engine/session/append.ts";
import { settleQueuedWrites } from "@/engine/session/infra.ts";
import { sessionDiscoveryRoots } from "@/engine/session/paths.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as tools from "@/engine/tools/registry.ts";
import { bootstrapLlmApiRegistry } from "@/engine/translator/bootstrap.ts";
import { registerBuiltinClassifiers } from "@/engine/transport/errors.ts";
import { registerPermissionPushEmitter } from "@/kernel/channels/permission.ts";
import { registerToolLabelResolver } from "@/kernel/channels/tool-label.ts";
import { claimInitialSetupHook } from "@/kernel/config/config.ts";
import { fireSetupHooksInBackground } from "@/kernel/hooks/handler.ts";
import { refreshMcpTools, setMcpToolRegistry } from "@/kernel/mcp/index.ts";
import { installEpipeGuard } from "@/kernel/std/proc/epipe.ts";
import {
  announceProcessRuntime,
  recoverAbandonedProcessGroups,
} from "@/kernel/std/proc/process-groups/index.ts";
import { installProcessSignalHandlers } from "@/kernel/std/proc/process-shutdown.ts";
import { parseArgs } from "@/modes/args.ts";
import { runInteractiveEntrypoint } from "@/modes/interactive/index.ts";
import {
  asksFolderTrustAtStart,
  fireSessionStartHooks,
} from "@/modes/interactive/start-folder-trust.ts";
import { maybeRunTerminalMode } from "@/modes/one-shot.ts";
import { runPrintEntrypoint } from "@/modes/print/entrypoint.ts";
import {
  ITERM2_COMMANDS,
  OSC,
  osc,
  PROGRESS_STATES,
  setTerminalProgressSequenceBuilder,
  type TerminalProgressState,
  wrapForSessionManager,
} from "@/terminal-runtime";
import { resolveToolLabel } from "@/ui/transcript/tool-render/label.ts";

const TERMINAL_PROGRESS_CODE: Record<TerminalProgressState, number> = {
  indeterminate: PROGRESS_STATES.INDETERMINATE,
  completed: PROGRESS_STATES.CLEAR,
  error: PROGRESS_STATES.ERROR,
};

setTerminalProgressSequenceBuilder((state) =>
  wrapForSessionManager(
    osc(OSC.ITERM2_COMMANDS, ITERM2_COMMANDS.PROGRESS_STATES, TERMINAL_PROGRESS_CODE[state]),
  ),
);

maybeReexecWithAllocLever();

if (typeof process.stdout.setMaxListeners === "function") process.stdout.setMaxListeners(0);
if (typeof process.stderr.setMaxListeners === "function") process.stderr.setMaxListeners(0);
if (typeof process.stdin.setMaxListeners === "function") process.stdin.setMaxListeners(0);

installEpipeGuard();

process.env.OTHERSIDE_EXECPATH = process.execPath;

installHeapDumpTrigger();
installGcCadence();
registerPermissionPushEmitter(emitPushEvent);
registerToolLabelResolver(resolveToolLabel);

export async function runCliEntrypoint(): Promise<void> {
  installProcessSignalHandlers(settleQueuedWrites);
  if (process.platform !== "win32") announceProcessRuntime();
  // Off the first paint: it only ever stops processes of runtimes proven gone,
  // and the shutdown sweep waits for it.
  void recoverAbandonedProcessGroups();
  bootstrapLlmApiRegistry();
  void refreshBedrockCatalog();
  void refreshGoogleCloudCatalog();
  registerBuiltinClassifiers();
  const mode = parseArgs(Bun.argv);
  if (mode.kind === "print") {
    if (mode.prompt.trim().length === 0 && !process.stdin.isTTY) {
      mode.prompt = (await Bun.stdin.text()).trim();
    }
    if (/^\/cd(?:\s|$)/.test(mode.prompt.trim())) {
      process.stdout.write("/cd isn't available in this environment.\n");
      return;
    }
  }
  const { setRuntimeKind } = await import("@/kernel/std/proc/runtime-mode.ts");
  setRuntimeKind(
    mode.kind === "print" || mode.kind === "interactive" || mode.kind === "piped"
      ? mode.kind
      : null,
  );
  const { setYoloMode } = await import("@/kernel/std/proc/yolo-mode.ts");
  setYoloMode((mode.kind === "interactive" || mode.kind === "print") && mode.yolo);

  if (await maybeRunTerminalMode(mode)) return;
  if (mode.kind !== "interactive" && mode.kind !== "print") return;

  retryAccountTrustRevocation();
  migrateSessionOwners();
  installProcessSignalHandlers(watchAccountTrust());
  registerAllBuiltins();
  setMcpToolRegistry(tools);

  const shouldFireSetupHook = claimInitialSetupHook();
  const thinkingDisplayOverride =
    mode.thinkingDisplay === null
      ? undefined
      : { showThinkingSummaries: mode.thinkingDisplay === "summarized" };
  const { cfg, allCreds, customCreds, agentFailures } = await loadStartupConfig(
    process.cwd(),
    thinkingDisplayOverride,
  );
  if (shouldFireSetupHook) fireSetupHooksInBackground(cfg, "init");
  // Before any server connects: the handshake tells them they may ask, so the
  // answer has to already be there when the first one does.
  const { serveElicitation } = await import("@/engine/mcp/elicitation.ts");
  const { serveMcpAutoBackground } = await import("@/engine/mcp/auto-background.ts");
  const { serveRoots } = await import("@/engine/mcp/roots.ts");
  const { watchServerNotices } = await import("@/engine/mcp/server-notices.ts");
  serveElicitation();
  serveMcpAutoBackground();
  serveRoots(() => process.cwd());
  watchServerNotices(() => process.cwd());
  const mcpBootLoad = refreshMcpTools(process.cwd())
    .then(async () => {
      const { refreshServerPrompts } = await import("@/engine/mcp/prompts.ts");
      await refreshServerPrompts();
    })
    .catch(() => {});

  const { effectiveResumeId, resumeLoad } = await resolveStartupResume(mode);
  const resumeRecords = resumeLoad.records;
  const resumeTailRecords = resumeLoad.tailRecords;
  const isResume = effectiveResumeId !== null;

  const {
    broker,
    initialProvider,
    initialModel,
    startsSignedOut,
    providerNamedAtLaunch,
    resumedOnNamedRoute,
  } = resolveStartupBroker({
    mode,
    cfg,
    allCreds,
    resumeRecords,
    isResume,
  });
  const signIns = resolveStartupSignIns({
    mode,
    provider: initialProvider,
    isResume,
    resumeRecords,
  });
  const { session, agent } = await buildResumedSession({
    ...(signIns ? { signIns } : {}),
    effectiveResumeId,
    resumeRecords,
    resumeRecordsArePartial: resumeLoad.recordsArePartial,
    resumeModelRecords: resumeLoad.modelRecords,
    resumeUsageRecords: resumeLoad.usageRecords,
    chainHead: resumeLoad.chainHead,
    resumeCwd: resumeLoad.cwd,
    resumePreservedImageLedger: resumeLoad.preservedImageLedger,
    isResume,
    broker,
    cfg,
    isPrint: mode.kind === "print",
  });
  // A run that never records a conversation turn leaves no session file behind.
  if (!isResume) holdTranscriptUntilFirstTurn(session);

  // A copy that names another sign-in records it before its first request.
  if (signIns && isResume) {
    const { appendRecord } = await import("@/engine/session/append.ts");
    const { nowIso, sessionMetaFromBrokerState } = await import("@/engine/session/index.ts");
    await appendRecord(session, sessionMetaFromBrokerState(session, broker.read(), nowIso()));
  } else if (resumedOnNamedRoute) {
    // A resume that names another route records it with its first turn.
    const { nowIso, sessionMetaFromBrokerState } = await import("@/engine/session/index.ts");
    session.pendingMeta = sessionMetaFromBrokerState(session, broker.read(), nowIso());
  }

  const accountUserId = currentUserId();
  if (accountUserId) bindSessionOwner(session.id, accountUserId);
  pruneStaleSessionOwners(session.id);

  await applyStartupWorktree({
    session,
    cfg,
    worktree: mode.worktree,
    tmux: mode.tmux,
    isResume,
    resumeRecords,
  });

  const sessionSource = isResume ? "resume" : "startup";
  // An untrusted folder's question comes first; the session starts once it is answered.
  const asksFolderTrust = asksFolderTrustAtStart(session.cwd);
  if (!asksFolderTrust) await fireSessionStartHooks(cfg, session, sessionSource);

  if (mode.kind === "print") {
    await mcpBootLoad;
    await runPrintEntrypoint({
      mode,
      agent,
      session,
      broker,
      initialProvider,
      initialModel,
      customCreds,
    });
    return;
  }

  await runInteractiveEntrypoint({
    agent,
    broker,
    session,
    cfg,
    startsSignedOut: !sessionHasCredential(
      { sessionId: session.id },
      initialProvider,
      () => !startsSignedOut,
    ),
    providerNamedAtLaunch,
    resumeTailRecords,
    agentFailures,
    folderTrustAtStart: asksFolderTrust ? { sessionSource } : null,
  });
}

function pruneStaleSessionOwners(activeSessionId: string): void {
  const existing = new Set<string>([activeSessionId]);
  try {
    for (const root of sessionDiscoveryRoots()) {
      if (!existsSync(root)) continue;
      for (const project of readdirSync(root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        for (const entry of readdirSync(join(root, project.name))) {
          if (entry.endsWith(".jsonl")) existing.add(entry.slice(0, -6));
        }
      }
    }
  } catch {
    return;
  }
  pruneOrphanedSessionOwners(existing);
}
