import { openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { restoreSessionTasks } from "@/engine/background/cron/restore.ts";
import { setTaskOutputSession } from "@/engine/background/tasks/output-files.ts";
import { Agent } from "@/engine/queue/index.ts";
import { resumeGoalFromRecords } from "@/engine/queue/state.ts";
import { restoreDiscoveredToolsFromRecords } from "@/engine/session/discovered-tools-restore.ts";
import {
  type loadSessionForResume,
  Session,
  sessionMetaFromBrokerState,
} from "@/engine/session/index.ts";
import { restoreSessionOpening } from "@/engine/session/opening/index.ts";
import { restoreReadStateFromRecords } from "@/engine/session/read-state-restore.ts";
import type { ToolOutputArchiveSessionRecord } from "@/engine/session/record/schema.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import {
  createToolOutputArchive,
  restoreToolOutputArchive,
} from "@/engine/tool-output-archive/index.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import { tellModelUntoldCallTalk } from "@/engine/voice/call-talk.ts";
import { closeUnfinishedVoiceChats } from "@/engine/voice/voice-chat-lines.ts";
import { initScratchpadDir } from "@/harness/routines/scratchpad.ts";
import type { loadConfig } from "@/kernel/config/config.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { Broker } from "@/store/app-store/broker.ts";

export async function buildResumedSession(args: {
  effectiveResumeId: string | null;
  resumeRecords: Awaited<ReturnType<typeof loadSessionForResume>>["records"];
  /** Whether those records are a reduced view; a full rewrite must refuse on one. */
  resumeRecordsArePartial: boolean;
  resumeModelRecords?: Awaited<ReturnType<typeof loadSessionForResume>>["modelRecords"];
  resumeUsageRecords: Awaited<ReturnType<typeof loadSessionForResume>>["usageRecords"];
  chainHead: Awaited<ReturnType<typeof loadSessionForResume>>["chainHead"];
  resumeCwd?: Awaited<ReturnType<typeof loadSessionForResume>>["cwd"];
  resumePreservedImageLedger?: Awaited<
    ReturnType<typeof loadSessionForResume>
  >["preservedImageLedger"];
  isResume: boolean;
  broker: Broker;
  cfg: Awaited<ReturnType<typeof loadConfig>>;
  isPrint?: boolean;
  cwd?: string;
  /** The extra sign-ins a new session or a fork starts on, by provider; a resume keeps its record's. */
  signIns?: Readonly<Record<string, string>>;
}): Promise<{ session: Session; agent: Agent }> {
  const {
    effectiveResumeId,
    resumeRecords,
    resumeRecordsArePartial,
    resumeModelRecords = resumeRecords,
    resumeUsageRecords,
    chainHead,
    resumeCwd,
    resumePreservedImageLedger,
    isResume,
    broker,
    cfg,
    isPrint,
  } = args;
  const sessionCwd = isResume && resumeCwd ? resumeCwd : (args.cwd ?? process.cwd());
  const session = new Session(effectiveResumeId ?? uuidv4(), sessionCwd);
  if (isResume) session.historyOrigin = "cold_resume";
  setTrackedCwd(session.cwd);
  initScratchpadDir(session.cwd, session.id);
  setTaskOutputSession({ sessionId: session.id, cwd: session.cwd });
  const { currentGitBranch } = await import("@/engine/session/paths.ts");
  const gitBranch = currentGitBranch(session.cwd);
  if (gitBranch) session.gitBranch = gitBranch;
  session.recordsArePartial = resumeRecordsArePartial;
  for (const record of resumeRecords) session.pushRecord(record);
  if (args.signIns) session.signIns = args.signIns;
  openSessionSignIns(session.id, session.signIns);
  for (const record of resumeUsageRecords) session.pushUsageRecord(record);
  if (isResume && resumePreservedImageLedger) {
    session.preservedImageLedger = resumePreservedImageLedger;
  }
  if (isResume) resumeGoalFromRecords(session.id, resumeRecords);
  if (isResume && chainHead) {
    session.chain.seed(chainHead);
  }
  session.messages.push(
    ...sanitizeMessages(sessionRecordsToMessages(resumeModelRecords), {
      preserveToolReferences: true,
      preservePromptSubmitContext: true,
    }),
  );
  if (isResume) restoreSessionOpening(session.id, resumeRecords);
  // A call cut short by its process is closed here, and talk the model never read waits for its next turn.
  if (isResume) {
    await closeUnfinishedVoiceChats(session).catch(() => {});
    tellModelUntoldCallTalk(session);
  }
  restoreReadStateFromRecords(resumeModelRecords);
  restoreDiscoveredToolsFromRecords(resumeModelRecords);
  if (isResume) restoreSessionTasks(resumeModelRecords);
  if (isResume) {
    const archiveRecords = resumeRecords
      .filter(
        (record): record is ToolOutputArchiveSessionRecord => record.type === "content_replacement",
      )
      .map((record) => ({
        kind: record.kind,
        toolUseId: record.toolUseId,
        replacement: record.replacement,
      }));
    session.toolOutputArchive = restoreToolOutputArchive(session.messages, archiveRecords);
  } else {
    session.toolOutputArchive = createToolOutputArchive();
  }
  const { nowIso } = await import("@/engine/session/record/index.ts");
  if (!isResume) {
    session.pendingMeta = sessionMetaFromBrokerState(session, broker.read(), nowIso());
  }
  const { getLastUsage } = await import("@/engine/session/compact/last-usage.ts");
  const agent = new Agent({ broker, session, config: cfg, getLastUsage });
  if (isResume) {
    const { loadSystemInjectionsForSession } = await import(
      "@/engine/session/system-injection-store.ts"
    );
    for (const event of loadSystemInjectionsForSession(session.id, session.storageCwd)) {
      session.pushSystemInjection(event);
    }
    const { replaySystemInjectionsFromRecords } = await import("@/engine/session/resume.ts");
    replaySystemInjectionsFromRecords(resumeRecords, agent, session.systemInjections);
  }
  if (!isPrint) {
    const { probeQuotaStatus } = await import("@/engine/providers/anthropic/quota-probe.ts");
    void probeQuotaStatus({ sessionId: session.id, cwd: session.storageCwd }, broker);
  }
  return { session, agent };
}
