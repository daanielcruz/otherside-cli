import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import type { PreservedImageLedger } from "@/engine/session/compact/preserved-image-ledger.ts";
import type { SystemInjectionEvent } from "@/engine/session/system-injection-store.ts";
import type { SessionWorktreeState } from "@/engine/session/worktree.ts";
import { TranscriptWriterHealth } from "@/engine/session/write-failure.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ToolOutputArchive } from "@/kernel/std/types/request.ts";
import type {
  HookEventRecord,
  SessionMetaRecord,
  SessionRecord,
  SessionStamp,
  UsageRecord,
} from "./schema.ts";

// Cap on hook events held in memory. Hook events accumulate per turn in long-running workflows, so keep a capped FIFO array on the session rather than in records[].
// 200 is comfortably above the deepest single-goal iteration count we have seen.
const MAX_IN_MEMORY_HOOK_EVENTS = 200;
// Cap on per-call usage records held in memory. Only fork/estimated usage goes
// here (main-turn usage persists on the assistant_message record). These are
// already aggregated in the offline stats cache; the per-call list is kept
// only to support requestUsageFromRecord on the live session. Usage records DO
// persist to the transcript jsonl; the cap only bounds the live in-memory store.
const MAX_IN_MEMORY_USAGE_RECORDS = 1000;

/** One serialized transcript line and the uuid its record carries, if any. */
export interface TranscriptLine {
  readonly text: string;
  readonly uuid: string | null;
}

export class SessionChain {
  headUuid: string | null = null;

  seed(headUuid: string): void {
    this.headUuid = headUuid;
  }
}

export class Session {
  historyOrigin: "new" | "cold_resume" | "cleared" = "new";
  id: string;
  /**
   * Mutable active cwd seen by the model/tools. Switched by session worktree
   * enter/exit via session/RequestContext state — never process.chdir().
   */
  cwd: string;
  /**
   * Project cwd used for transcript / tool-result persistence.
   * Rewritten by /cd when the session project identity relocates, and by
   * worktree enter/exit — the transcript follows the active worktree and
   * returns to the pre-enter project anchor on exit.
   */
  storageCwd: string;
  gitBranch?: string;
  clientContext?: string;
  /** The extra sign-in fixed for each provider when the session was created; one is let go only once it is no longer stored. */
  signIns: Readonly<Record<string, string>> = {};
  /** Main-session worktree controller state (subagents use a separate map). */
  worktree: SessionWorktreeState | null = null;
  readonly records: SessionRecord[] = [];
  readonly messages: Message[] = [];
  readonly events: { ts: number; kind: string; payload: unknown }[] = [];
  readonly hookEvents: HookEventRecord[] = [];
  readonly usageRecords: UsageRecord[] = [];
  readonly systemInjections: SystemInjectionEvent[] = [];
  readonly additionalWorkingDirectories = new Set<string>();
  endedByModel = false;
  eventSeq = 0;
  readonly chain = new SessionChain();
  readonly transcriptWriterHealth = new TranscriptWriterHealth();
  /**
   * Images already stored in full on a persisted compaction mark. Later marks
   * carrying the same image serialize a reference instead of the payload.
   */
  preservedImageLedger: PreservedImageLedger = new Map();
  /**
   * True when `records` came back from a large resume as a reduced view, holding
   * bodyless stubs for turns it did not materialize. Any write that reconstructs
   * the transcript from `records` must refuse while this holds.
   */
  recordsArePartial = false;
  pendingMeta: SessionMetaRecord | null = null;
  /**
   * Lines of a new session that are not in its file yet: the file starts with the
   * first conversation turn, so a run that never records one leaves no file. Null
   * once the file is written to, and for a session continued from a stored file.
   */
  heldLines: TranscriptLine[] | null = null;
  pendingUserSubmissionId: string | null = null;
  toolOutputArchive?: ToolOutputArchive;

  constructor(id: string, cwd: string = process.cwd()) {
    this.id = id;
    this.cwd = cwd;
    this.storageCwd = cwd;
  }

  stamp(): SessionStamp {
    // Transcript identity is always the project storage cwd, not the active
    // worktree path. Worktree session state travels as its own transcript
    // record (`worktree_state`), never on this per-line stamp.
    const s: SessionStamp = {
      sessionId: this.id,
      cwd: this.storageCwd,
      version: OTHERSIDE_VERSION,
    };
    if (this.gitBranch) s.gitBranch = this.gitBranch;
    return s;
  }

  append(kind: string, payload: unknown): void {
    this.eventSeq += 1;
    this.events.push({ ts: Date.now(), kind, payload });
    if (this.events.length > 256) {
      this.events.splice(0, this.events.length - 256);
    }
  }

  pushHookEvent(r: HookEventRecord): void {
    this.hookEvents.push(r);
    if (this.hookEvents.length > MAX_IN_MEMORY_HOOK_EVENTS) {
      this.hookEvents.splice(0, this.hookEvents.length - MAX_IN_MEMORY_HOOK_EVENTS);
    }
  }

  pushUsageRecord(r: UsageRecord): void {
    this.usageRecords.push(r);
    if (this.usageRecords.length > MAX_IN_MEMORY_USAGE_RECORDS) {
      this.usageRecords.splice(0, this.usageRecords.length - MAX_IN_MEMORY_USAGE_RECORDS);
    }
  }

  pushSystemInjection(r: SystemInjectionEvent): void {
    this.systemInjections.push(r);
  }

  pushRecord(r: SessionRecord): void {
    // A session_meta cwd names the storage home at write time; replaying it
    // never moves the active cwd, which only /cd and worktrees own.
    if (r.type === "session_meta") {
      if (r.clientContext !== undefined) this.clientContext = r.clientContext;
      this.restoreSignIns(r);
    }
    this.records.push(r);
  }

  restoreSignIns(meta: SessionMetaRecord | undefined): void {
    this.signIns = meta?.signIns ?? {};
  }
}
