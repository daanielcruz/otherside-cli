import { realpathSync, statSync } from "node:fs";
import { buildResumedSession } from "@/boot/startup-session.ts";
import {
  closeSessionSignIns,
  releaseRemovedSignIns,
  sessionSignInDetails,
} from "@/engine/accounts/session-sign-in.ts";
import { list as backgroundTasks, stopTaskForUser } from "@/engine/background/tasks/background.ts";
import { applyFolderContent } from "@/engine/folder-trust/apply.ts";
import { isImportedSession } from "@/engine/import/continue.ts";
import { appendRecord, appendRecords } from "@/engine/session/append.ts";
import { appendArchiveState, restampSessionArchive } from "@/engine/session/archive.ts";
import { conversationCopy, copySession } from "@/engine/session/copy.ts";
import { deleteSession } from "@/engine/session/delete.ts";
import { cleanupSessionHeapState } from "@/engine/session/finalize.ts";
import { forgetLastClientMark, restampLastClient } from "@/engine/session/last-client.ts";
import {
  type ListedSession,
  listSessions,
  parseSessionListCursor,
  sessionHolderFrom,
  sessionListCursorText,
} from "@/engine/session/listing.ts";
import { findSessionPath, sessionPathForCwd } from "@/engine/session/paths.ts";
import { loadSession, loadSessionForResume } from "@/engine/session/reader.ts";
import { nowIso, type SessionRecord } from "@/engine/session/record/schema.ts";
import {
  claimSession,
  releaseSession,
  type SessionRegistryEntry,
  sessionHeldElsewhere,
} from "@/engine/session/registry.ts";
import { returnSessionHome } from "@/engine/session/resume-load.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { appendCustomTitleToPath, restampSessionTitles } from "@/engine/session/title/store.ts";
import { cleanupConversationShells } from "@/engine/tools/builtins/background.ts";
import { isFolderContentHeld } from "@/kernel/config/project-trust.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { stopSessionProcessGroups } from "@/kernel/std/proc/process-groups/index.ts";
import { invalidParams, ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type {
  SessionListQuery,
  SessionMetadataUpdate,
  SessionSetup,
} from "@/modes/acp/protocol/schema.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { createSessionBroker } from "./broker.ts";
import { SESSION_PAGE_SIZE, SESSION_PREVIEW_CHARS } from "./constants.ts";
import { SessionContext } from "./context.ts";
import { openSessionMcp } from "./mcp.ts";
import { newSessionStart, startSignIns } from "./start.ts";

/** The extra sign-ins the latest settings of a session's records name. */
function recordedSignIns(records: readonly SessionRecord[]): Record<string, string> {
  let signIns: Record<string, string> = {};
  for (const record of records)
    if (record.type === "session_meta") signIns = { ...(record.signIns ?? {}) };
  return signIns;
}

import type { OpenSession } from "./types.ts";

interface SessionOpening {
  id: string;
  setup: SessionSetup;
  resume?: boolean;
  fresh?: boolean;
  brokerRecords?: SessionRecord[];
}

/** What an open session's configuration was taken from: its setup, and whether its folder's content was held. */
interface SessionFolder {
  setup: SessionSetup;
  held: boolean;
}

export class SessionInventory {
  private readonly open = new Map<string, OpenSession>();
  private readonly folders = new Map<string, SessionFolder>();

  /** `clientName` reads the name the client gave at initialize. */
  constructor(private readonly clientName: () => string | null) {}

  values(): IterableIterator<OpenSession> {
    return this.open.values();
  }

  isOpen(id: string): boolean {
    return this.open.has(id);
  }

  has(opened: OpenSession): boolean {
    return this.open.get(opened.session.id) === opened;
  }

  get(id: string): OpenSession {
    const session = this.open.get(id);
    if (!session) invalidParams(`Session '${id}' is not open.`);
    return session;
  }

  async create(setup: SessionSetup): Promise<OpenSession> {
    return this.openSession({ setup, id: uuidv4(), fresh: true });
  }

  async resume(id: string, setup: SessionSetup): Promise<OpenSession> {
    const current = this.open.get(id);
    if (current) {
      if (realpathSync(current.session.storageCwd) !== realpathSync(setup.cwd))
        invalidParams("The session cwd does not match.");
      await this.reopenMcp(current, setup);
      const folder = this.folders.get(id);
      if (folder) folder.setup = setup;
      const clientContext = setup._meta?.["otherside/clientContext"];
      if (clientContext !== undefined) await this.saveSelection(current, clientContext);
      return current;
    }
    if (!findSessionPath(id)) invalidParams(`Session '${id}' was not found.`);
    if (isImportedSession(id)) throw importedRefusal();
    return this.openSession({ id, setup, resume: true });
  }

  /** Replaces an open session's MCP servers with the ones `setup` and its folder give now. */
  private async reopenMcp(opened: OpenSession, setup: SessionSetup): Promise<void> {
    const mcp = await openSessionMcp(
      `${opened.session.id}:${uuidv4()}`,
      setup,
      opened.agent.deps.config,
    );
    await opened.mcp.close();
    opened.mcp = mcp;
  }

  /** The open sessions whose folder's content is held now and was not when they were resolved, or the reverse. */
  sessionsWithTrustChanged(): OpenSession[] {
    return [...this.open.values()].filter((opened) => {
      const folder = this.folders.get(opened.session.id);
      return folder !== undefined && isFolderContentHeld(folder.setup.cwd) !== folder.held;
    });
  }

  /**
   * Takes the folder's configuration again in each session whose folder's trust
   * changed: settings re-resolved, skills, agents and plugins reloaded, and its MCP
   * servers reopened. The conversation, route, mode and client context stay.
   */
  async applyFolderTrust(sessions: readonly OpenSession[]): Promise<void> {
    for (const opened of sessions) {
      const folder = this.folders.get(opened.session.id);
      if (!folder || !this.has(opened)) continue;
      folder.held = isFolderContentHeld(folder.setup.cwd);
      await applyFolderContent(opened.agent, folder.setup.cwd);
      await this.reopenMcp(opened, folder.setup);
    }
  }

  async fork(id: string, setup: SessionSetup): Promise<OpenSession> {
    if (!findSessionPath(id)) invalidParams(`Session '${id}' was not found.`);
    if (isImportedSession(id)) return this.resume(await copySession(id), setup);
    const source = await loadSession(id);
    const fork = await this.openSession({ id: uuidv4(), setup, brokerRecords: source });
    await appendRecords(fork.session, conversationCopy(id, source));
    await this.saveSelection(fork);
    // Rebuild context from the durable fork, including compacted and preserved content.
    await this.close(fork.session.id);
    return this.resume(fork.session.id, setup);
  }

  private async openSession(options: SessionOpening): Promise<OpenSession> {
    const { id, setup } = options;
    try {
      if (!statSync(setup.cwd).isDirectory()) invalidParams("cwd must be a directory.");
    } catch {
      invalidParams("cwd must be an existing directory.");
    }
    this.claim(id, setup.cwd);
    try {
      return await this.startSession(options);
    } catch (error) {
      releaseSession(id);
      throw error;
    }
  }

  /** Takes the session for this process, or refuses because another running process holds it. */
  private claim(id: string, cwd: string): void {
    const claim = claimSession({
      sessionId: id,
      cwd,
      client: "acp",
      clientName: this.clientName(),
    });
    if (!claim.claimed) throw sessionHeldRefusal(claim.holder);
  }

  /** Deletes a stored session and everything kept under its id; a session any process holds is refused. */
  async delete(id: string): Promise<void> {
    storedSessionPath(id);
    const deletion = await deleteSession({
      sessionId: id,
      client: "acp",
      clientName: this.clientName(),
    });
    if (!deletion.deleted) throw sessionHeldRefusal(deletion.holder);
  }

  /** Renames or archives a stored session without opening it; another process's session is left alone. */
  async updateMetadata(input: SessionMetadataUpdate): Promise<void> {
    const path = storedSessionPath(input.sessionId);
    if (isImportedSession(input.sessionId)) throw importedRefusal();
    const holder = sessionHeldElsewhere(input.sessionId);
    if (holder !== null) throw sessionHeldRefusal(holder);
    if (input.title !== undefined)
      await appendCustomTitleToPath(path, input.sessionId, input.title);
    if (input.archived !== undefined)
      await appendArchiveState(path, input.sessionId, input.archived);
  }

  private async startSession(options: SessionOpening): Promise<OpenSession> {
    const { id, setup, resume = false } = options;
    // A client reopens a conversation from the folder it knows; one that moved comes back to it.
    if (resume) await returnSessionHome(id, setup.cwd);
    const loaded = resume ? await loadSessionForResume(id, setup.cwd) : null;
    if (loaded?.cwd && realpathSync(loaded.cwd) !== realpathSync(setup.cwd))
      invalidParams("The session cwd does not match.");
    const held = isFolderContentHeld(setup.cwd);
    const config = resolveConfig(setup.cwd);
    const start = options.fresh ? await newSessionStart(config, setup) : null;
    const broker = createSessionBroker(
      config,
      loaded?.records ?? options.brokerRecords ?? [],
      start?.route,
    );
    let signIns: Record<string, string> | undefined;
    try {
      signIns =
        start?.signIns ??
        (options.brokerRecords
          ? startSignIns(
              broker.read().provider,
              setup._meta?.["otherside/signIn"],
              recordedSignIns(options.brokerRecords),
            )
          : undefined);
    } catch (error) {
      broker.release();
      throw error;
    }
    const mcp = await openSessionMcp(`${id}:${uuidv4()}`, setup, config).catch((error: unknown) => {
      broker.release();
      throw error;
    });
    try {
      const { session, agent } = await buildResumedSession({
        effectiveResumeId: id,
        resumeRecords: loaded?.records ?? [],
        resumeRecordsArePartial: loaded?.recordsArePartial ?? false,
        resumeModelRecords: loaded?.modelRecords ?? [],
        resumeUsageRecords: loaded?.usageRecords ?? [],
        chainHead: loaded?.chainHead ?? null,
        ...(loaded
          ? { resumeCwd: loaded.cwd, resumePreservedImageLedger: loaded.preservedImageLedger }
          : {}),
        isResume: resume,
        broker,
        cfg: config,
        isPrint: true,
        cwd: setup.cwd,
        ...(signIns ? { signIns } : {}),
      });
      const opened: OpenSession = {
        session,
        agent,
        broker,
        mcp,
        context: new SessionContext(session, broker),
        titleAttempted: session.records.some((record) => record.type === "user_message"),
      };
      if (!resume && options.brokerRecords)
        for (const record of options.brokerRecords)
          if (record.type === "session_meta" && record.clientContext !== undefined)
            session.clientContext = record.clientContext;
      const clientContext = setup._meta?.["otherside/clientContext"];
      const released = releaseRemovedSignIns(session);
      if (!resume) {
        session.pendingMeta = null;
        await this.saveSelection(opened, clientContext);
      } else if (clientContext !== undefined || released)
        await this.saveSelection(opened, clientContext);
      this.open.set(id, opened);
      this.folders.set(id, { setup, held });
      return opened;
    } catch (error) {
      if (!this.open.has(id)) closeSessionSignIns(id);
      await mcp.close();
      broker.release();
      throw error;
    }
  }

  saveSelection(opened: OpenSession, clientContext = opened.session.clientContext): Promise<void> {
    return appendRecord(opened.session, {
      ...sessionMetaFromBrokerState(opened.session, opened.broker.read(), nowIso()),
      ...(clientContext !== undefined ? { clientContext } : {}),
    });
  }

  async records(id: string): Promise<SessionRecord[]> {
    return loadSession(id);
  }

  async requireUnusedMessageId(opened: OpenSession, messageId: string): Promise<void> {
    const records = [...opened.session.records, ...(await this.records(opened.session.id))];
    if (records.some((record) => "uuid" in record && record.uuid === messageId))
      invalidParams("The messageId already identifies a session record.");
  }

  async list(query: SessionListQuery): Promise<ProtocolObject> {
    const after = query.cursor ? parseSessionListCursor(query.cursor) : null;
    if (query.cursor && after === null) invalidParams("Unknown session cursor.");
    const limit = query._meta?.["otherside/list"]?.limit ?? SESSION_PAGE_SIZE;
    const page = await listSessions({
      cwd: query.cwd,
      after,
      limit: Math.min(limit, SESSION_PAGE_SIZE),
    });
    return {
      sessions: page.sessions.map(sessionInfo),
      ...(page.nextCursor !== null ? { nextCursor: sessionListCursorText(page.nextCursor) } : {}),
    };
  }

  async close(id: string): Promise<void> {
    const opened = this.get(id);
    this.open.delete(id);
    this.folders.delete(id);
    // Stopping a helper publishes its final notification while its store is still bound.
    for (const task of backgroundTasks())
      if (task.sessionId === id && task.status === "running") stopTaskForUser(task);
    opened.agent.dispose();
    await cleanupConversationShells(id);
    await opened.mcp.close();
    await stopSessionProcessGroups(id);
    cleanupSessionHeapState(id, opened.session.storageCwd);
    await keepMetadataInReach(sessionPathForCwd(opened.session.storageCwd, id));
    forgetLastClientMark(id);
    closeSessionSignIns(id);
    releaseSession(id);
    opened.broker.release();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.open.keys()].map((id) => this.close(id)));
  }
}

/** A session let go keeps its title, archive and last-client lines where listing reads them. */
async function keepMetadataInReach(path: string): Promise<void> {
  try {
    await restampSessionTitles(path);
    await restampSessionArchive(path);
    await restampLastClient(path);
  } catch (error) {
    process.stderr.write(
      `ACP session close: ${error instanceof Error ? error.message : "metadata restamp failed"}\n`,
    );
  }
}

function storedSessionPath(id: string): string {
  const path = findSessionPath(id);
  if (path === null) invalidParams(`Session '${id}' was not found.`);
  return path;
}

/** The typed refusal for a session a running process holds, this agent included. */
function sessionHeldRefusal(holder: SessionRegistryEntry): ProtocolError {
  const live = sessionHolderFrom(holder);
  const message = live.self
    ? "Session is open in this agent; close it first."
    : "Session is open in another process.";
  return new ProtocolError(-32600, message, { reason: "live", holder: live });
}

/** An imported session is never written here; it is continued in a copy. */
function importedRefusal(): ProtocolError {
  return new ProtocolError(-32600, "Imported sessions are continued in a copy: use session/fork.", {
    reason: "imported",
  });
}

function sessionInfo(listed: ListedSession): ProtocolObject {
  return {
    sessionId: listed.stat.id,
    cwd: listed.cwd,
    title: listed.title,
    updatedAt: new Date(listed.stat.mtime).toISOString(),
    _meta: {
      "otherside/session": {
        createdAt: listed.createdAt,
        directory: listed.directory,
        worktree: listed.worktree,
        branch: listed.branch,
        route: listed.route,
        ...(Object.keys(listed.signIns).length > 0
          ? { signIns: sessionSignInDetails(listed.signIns) }
          : {}),
        preview:
          listed.preview !== null
            ? Array.from(listed.preview).slice(0, SESSION_PREVIEW_CHARS).join("")
            : null,
        userMessages: null,
        sizeBytes: listed.stat.sizeBytes,
        archived: listed.archived,
        origin: listed.origin,
        live: listed.holder,
        lastClient: listed.lastClient,
      },
    },
  };
}

export type { OpenSession } from "./types.ts";
