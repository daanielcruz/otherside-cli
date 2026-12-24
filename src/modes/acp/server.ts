import { setSessionClientName } from "@/engine/session/last-client.ts";
import { subscribeAccountUsage } from "@/engine/session/usage/account.ts";
import { notifyPermissionContextChanged } from "@/kernel/channels/permission.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { onSettingsChanged, watchSettingsFiles } from "@/kernel/config/settings-watch.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { subscribeCredentialChanges } from "@/kernel/storage/credentials.ts";
import { AcpAccounts } from "@/modes/acp/account.ts";
import { SessionActivity } from "@/modes/acp/activity.ts";
import { catalogSettings, providerCatalog } from "@/modes/acp/catalog.ts";
import { completeText } from "@/modes/acp/complete.ts";
import { AcpConversation, type ConversationServices } from "@/modes/acp/conversation.ts";
import { AcpDictation } from "@/modes/acp/dictation.ts";
import { AcpExtensions } from "@/modes/acp/extensions.ts";
import { investigate } from "@/modes/acp/investigate.ts";
import { CoalescedUpdate } from "@/modes/acp/protocol/coalesced-update.ts";
import { ProtocolError, parseParams } from "@/modes/acp/protocol/errors.ts";
import { initializeResponse } from "@/modes/acp/protocol/negotiation.ts";
import {
  configParams,
  initializeParams,
  listSessionParams,
  modelParams,
  modeParams,
  newSessionParams,
  promptParams,
  resumeSessionParams,
  sessionMessageParams,
  sessionParams,
  sessionReadParams,
  sessionUpdateParams,
  steerParams,
} from "@/modes/acp/protocol/schema.ts";
import type {
  ProtocolClient,
  ProtocolHandler,
  ProtocolObject,
  ProtocolReply,
  ProtocolVersion,
} from "@/modes/acp/protocol/types.ts";
import { readSessionHistory } from "@/modes/acp/session/history.ts";
import { type OpenSession, SessionInventory } from "@/modes/acp/session/index.ts";
import { replayConversation } from "@/modes/acp/session/replay.ts";
import { rewindSession } from "@/modes/acp/session/rewind.ts";
import {
  applySessionSelection,
  modelSelection,
  type SessionSelection,
  sessionOptions,
  sessionResponse,
  sessionSignInsMeta,
} from "@/modes/acp/session/selection.ts";
import { publishSessionTitle, renamedTitleMeta } from "@/modes/acp/session/title.ts";
import { AcpSettings } from "@/modes/acp/settings.ts";
import { promptText } from "@/modes/acp/turn/content.ts";
import { SessionTurn } from "@/modes/acp/turn/index.ts";
import { readUsage, readUsageHistory, resetUsage, usageUpdate } from "@/modes/acp/usage.ts";

export class AcpServer implements ProtocolHandler {
  private version: ProtocolVersion | null = null;
  private questionsAvailable = false;
  private clientName: string | null = null;
  private sessionTitles = false;
  private readonly sessions = new SessionInventory(() => this.clientName);
  private activeTurn: SessionTurn | null = null;
  private pendingChange: Promise<ProtocolObject> | null = null;
  /** The user settings changed: open sessions compare their folder's trust once the agent is idle. */
  private trustMayHaveChanged = false;
  private trustReload: Promise<void> | null = null;
  private stopping = false;
  private configurationRefresh: Promise<void> = Promise.resolve();
  /** The user settings the client's catalog was last built from. */
  private catalogSettings: string | null = null;
  private readonly stopCredentialChanges: () => void;
  private readonly stopSettingsChanges: () => void;
  private readonly stopSettingsWatch: () => void;

  private readonly accounts: AcpAccounts;
  private readonly dictation: AcpDictation;
  private readonly conversation: AcpConversation;
  private readonly settings: AcpSettings;
  private readonly extensions: AcpExtensions;
  private readonly stopUsageChanges: () => void;
  private readonly activity: SessionActivity;
  private readonly usageUpdates = new CoalescedUpdate(() => {
    if (this.stopping || this.activeTurn) return;
    this.usageDirty = false;
    this.queueRefresh(async () => {
      const snapshot = await usageUpdate(this.sessions);
      if (!this.stopping) await this.client.notify("_otherside/usage_changed", { ...snapshot });
    });
  });
  private usageDirty = false;

  constructor(
    private readonly client: ProtocolClient,
    options: { conversation?: ConversationServices } = {},
  ) {
    this.accounts = new AcpAccounts(client);
    this.dictation = new AcpDictation(client);
    this.conversation = new AcpConversation(
      this.sessions,
      client,
      () => this.version,
      (sessionId) => this.activeTurn?.opened.session.id === sessionId,
      options.conversation,
    );
    this.settings = new AcpSettings(client, this.sessions, () => this.version);
    this.activity = new SessionActivity(this.sessions, client);
    this.extensions = new AcpExtensions(client);
    this.stopUsageChanges = subscribeAccountUsage(() => {
      this.usageDirty = true;
      this.queueUsageChange();
    });
    this.stopCredentialChanges = subscribeCredentialChanges(() => {
      this.queueRefresh(() => this.refreshCatalogAndSessionOptions());
    });
    this.stopSettingsChanges = onSettingsChanged(({ scope }) => {
      if (scope !== "user") return;
      this.conversation.settingsChanged();
      this.queueRefresh(() => this.refreshDefaults());
      this.trustMayHaveChanged = true;
      this.reloadTrustWhenIdle();
    });
    this.stopSettingsWatch = watchSettingsFiles(process.cwd());
  }

  private queueUsageChange(): void {
    if (!this.version || this.stopping || this.activeTurn || !this.usageDirty) return;
    this.usageUpdates.schedule();
  }

  private queueRefresh(refresh: () => Promise<void>): void {
    this.configurationRefresh = this.configurationRefresh.then(refresh).catch((error: unknown) => {
      process.stderr.write(
        `ACP configuration refresh: ${error instanceof Error ? error.message : "Refresh failed"}\n`,
      );
    });
  }

  /**
   * Open sessions whose folder was trusted or stopped being trusted take its
   * configuration again: at once when idle, else once the running turn or session
   * change ends. A prompt that arrives meanwhile waits for the reload.
   */
  private reloadTrustWhenIdle(): void {
    if (!this.trustMayHaveChanged || this.stopping || this.activeTurn || this.pendingChange) return;
    this.trustMayHaveChanged = false;
    const changed = this.sessions.sessionsWithTrustChanged();
    if (changed.length === 0) return;
    const reload = this.change(async () => {
      await this.sessions.applyFolderTrust(changed);
      return {};
    }).then(
      () => {},
      (error: unknown) => {
        process.stderr.write(
          `ACP folder trust reload: ${error instanceof Error ? error.message : "Reload failed"}\n`,
        );
      },
    );
    this.trustReload = reload;
    void reload.finally(() => {
      if (this.trustReload === reload) this.trustReload = null;
    });
  }

  private openSessionRoute(sessionId: string): ProviderModelRoute | undefined {
    if (!this.sessions.isOpen(sessionId)) return undefined;
    const { provider, model } = this.sessions.get(sessionId).broker.read();
    return { provider, model };
  }

  private async refreshDefaults(): Promise<void> {
    const version = this.version;
    if (!version || this.stopping) return;
    if (catalogSettings(loadConfigSync()) === this.catalogSettings) return;
    await this.publishCatalog(version);
  }

  private async publishCatalog(version: ProtocolVersion): Promise<void> {
    const catalog = await providerCatalog(version);
    if (this.stopping) return;
    this.catalogSettings = catalogSettings(loadConfigSync());
    await this.client.notify("_otherside/catalog_changed", catalog);
  }

  private async refreshCatalogAndSessionOptions(): Promise<void> {
    const version = this.version;
    if (!version || this.stopping) return;
    await this.publishCatalog(version);
    for (const opened of this.sessions.values()) {
      const configOptions = await sessionOptions(opened, version);
      if (this.stopping || !this.sessions.has(opened)) continue;
      await this.client.notify("session/update", {
        sessionId: opened.session.id,
        update: { sessionUpdate: "config_option_update", configOptions },
      });
    }
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<ProtocolReply> {
    if (this.stopping) throw new ProtocolError(-32600, "Agent is shutting down.");
    if (method === "initialize") {
      if (this.version) throw new ProtocolError(-32600, "Already initialized.");
      const input = parseParams(initializeParams, params);
      this.version = input.protocolVersion === 1 ? 1 : 2;
      const capabilities = this.version === 1 ? input.clientCapabilities : input.capabilities;
      this.questionsAvailable = !!capabilities?.elicitation?.form;
      this.clientName = (this.version === 1 ? input.clientInfo : input.info)?.name ?? null;
      setSessionClientName(this.clientName);
      this.sessionTitles = !!capabilities?._meta?.["otherside/sessionTitles"];
      this.catalogSettings = catalogSettings(loadConfigSync());
      return {
        result: initializeResponse(this.version, {
          conversationAudio: this.conversation.audioAvailable(),
        }),
      };
    }
    const version = this.version;
    if (!version) throw new ProtocolError(-32600, "Initialize the connection first.");
    if (method === "_otherside/catalog") return { result: await providerCatalog(version) };
    if (method === "_otherside/complete")
      return {
        result: await completeText(params, {
          signal,
          openSessionRoute: (sessionId) => this.openSessionRoute(sessionId),
        }),
      };
    if (method === "_otherside/investigate") return { result: await investigate(params, signal) };
    if (method === "_otherside/usage")
      return { result: { ...(await readUsage(params, this.sessions)) } };
    if (method === "_otherside/usage_history")
      return { result: { ...(await readUsageHistory(params)) } };
    if (method === "_otherside/usage_reset") return { result: { ...(await resetUsage(params)) } };
    if (method === "_otherside/settings") return { result: await this.settings.list(params) };
    if (method === "_otherside/settings_update") {
      const result = await this.settings.update(params);
      this.queueRefresh(() => this.refreshDefaults());
      return { result };
    }
    if (method.startsWith("_otherside/ext_")) {
      const reply = await this.extensions.request(method, params);
      if (reply) return reply;
    }
    if (method === "_otherside/session_activity") {
      const { sessionId } = parseParams(sessionParams, params);
      return { result: this.activity.snapshot(this.sessions.get(sessionId)) };
    }
    if (method === "_otherside/conversation_status")
      return { result: await this.conversation.status(params) };
    if (method === "_otherside/conversation_provider")
      return { result: await this.conversation.provider(params) };
    if (method === "_otherside/conversation_start")
      return { result: await this.conversation.start(params) };
    if (method === "_otherside/conversation_stop")
      return { result: this.conversation.stop(params) };
    if (method === "_otherside/conversation_update")
      return { result: this.conversation.update(params) };
    if (method === "_otherside/dictation_status")
      return { result: await this.dictation.status(params) };
    if (method === "_otherside/dictation_start") return this.dictation.start(params);
    if (method === "_otherside/dictation_finish")
      return { result: await this.dictation.finish(params) };
    if (method === "_otherside/dictation_cancel") return { result: this.dictation.cancel(params) };
    if (method === "session/delete") {
      const { sessionId } = parseParams(sessionParams, params);
      await this.sessions.delete(sessionId);
      return { result: {} };
    }
    if (method === "_otherside/session_update") {
      const input = parseParams(sessionUpdateParams, params);
      await this.sessions.updateMetadata(input);
      if (input.title !== undefined && this.sessions.isOpen(input.sessionId))
        await publishSessionTitle(this.client, input.sessionId, input.title);
      return { result: {} };
    }
    if (method === "_otherside/session_read")
      return { result: await readSessionHistory(parseParams(sessionReadParams, params), version) };
    if (method === "_otherside/sign_in") return this.accounts.start(params, signal);
    if (method === "_otherside/sign_in_submit") return this.accounts.submit(params);
    if (method === "_otherside/sign_in_cancel") return this.accounts.cancel(params);
    if (method === "_otherside/sign_out") return this.accounts.signOut(params);
    if (method === "_otherside/sign_in_use") return this.accounts.use(params);
    if (method === "_otherside/sign_in_update") return this.accounts.update(params);
    if (method === "_otherside/session_rewind") {
      const { sessionId, messageId } = parseParams(sessionMessageParams, params);
      return {
        result: await this.changeSession(async () => {
          const opened = this.sessions.get(sessionId);
          const before = this.activity.snapshot(opened);
          const result = await rewindSession(opened, messageId);
          opened.context.rewound();
          try {
            await this.publishContext(opened);
            const configOptions = await sessionOptions(opened, version);
            await this.client.notify("session/update", {
              sessionId,
              update: { sessionUpdate: "config_option_update", configOptions },
            });
            const after = this.activity.snapshot(opened);
            if (JSON.stringify(before) !== JSON.stringify(after))
              await this.client.notify("_otherside/session_activity_changed", after);
          } catch {
            process.stderr.write(
              "Conversation rewound; session option refresh could not be published.\n",
            );
          }
          return result;
        }),
      };
    }
    if (method === "_otherside/session_steer") {
      const input = parseParams(steerParams, params);
      const turn = this.steerTurn(input.sessionId);
      await turn.steering.accept(input.messageId, input.prompt, () =>
        this.sessions.requireUnusedMessageId(turn.opened, input.messageId),
      );
      return { result: {} };
    }
    if (method === "_otherside/session_send_now") {
      const { sessionId } = parseParams(sessionParams, params);
      this.steerTurn(sessionId).sendNow();
      return { result: {} };
    }
    if (method === "_otherside/session_steer_cancel") {
      const { sessionId, messageId } = parseParams(sessionMessageParams, params);
      const opened = this.sessions.get(sessionId);
      if (this.activeTurn?.opened !== opened)
        throw new ProtocolError(-32602, "The steer is unknown or already delivered.");
      await this.activeTurn.steering.withdraw(messageId);
      return { result: {} };
    }
    if (method === "session/prompt") {
      if (this.trustReload) await this.trustReload;
      this.requireIdle();
      const input = parseParams(promptParams, params);
      const opened = this.sessions.get(input.sessionId);
      const messageId = input._meta?.["otherside/messageId"];
      if (messageId) {
        await this.sessions.requireUnusedMessageId(opened, messageId);
        this.requireIdle();
        if (!this.sessions.has(opened)) throw new ProtocolError(-32602, "Session is not open.");
      }
      this.activity.activate(opened);
      const voiceWorkId = input._meta?.["otherside/voiceWork"];
      const voiceWork = voiceWorkId
        ? this.conversation.beginWork(voiceWorkId, opened, promptText(input.prompt))
        : null;
      const turn = new SessionTurn(opened, {
        client: this.client,
        version,
        questionsAvailable: this.questionsAvailable,
        titles: this.sessionTitles,
        prompt: input.prompt,
        ...(messageId ? { messageId } : {}),
        ...(voiceWorkId
          ? {
              spoken: {
                speech: voiceWork?.speech ?? [],
                ...(voiceWork ? { followed: true } : {}),
              },
            }
          : {}),
        settled: () => {
          if (this.activeTurn === turn) this.activeTurn = null;
          this.queueUsageChange();
          this.reloadTrustWhenIdle();
        },
      });
      this.activeTurn = turn;
      if (voiceWork) void turn.done.then(voiceWork.finished, voiceWork.finished);
      if (version === 2) {
        void turn.done.catch((error: unknown) => {
          process.stderr.write(
            `ACP turn: ${error instanceof Error ? error.message : "Turn failed"}\n`,
          );
        });
        return { result: {}, afterResponse: () => turn.start() };
      }
      turn.start();
      const result = await turn.done;
      if (result.error)
        throw new ProtocolError(result.error.code, result.error.message, result.error.data);
      return { result };
    }
    if (method === "session/list")
      return { result: await this.sessions.list(parseParams(listSessionParams, params ?? {})) };
    if (method === "session/cancel") {
      this.notification(method, params);
      return { result: {} };
    }
    if (method === "session/close") {
      const { sessionId } = parseParams(sessionParams, params);
      this.conversation.sessionClosing(sessionId);
      if (this.activeTurn?.opened.session.id === sessionId) {
        const turn = this.activeTurn;
        turn.cancel();
        turn.start();
        await turn.done;
      }
      return {
        result: await this.changeSession(async () => {
          this.activity.unwatch(sessionId);
          this.settings.unfollow(sessionId);
          await this.sessions.close(sessionId);
          return {};
        }),
      };
    }
    if (
      method === "session/set_mode" ||
      method === "session/set_model" ||
      method === "session/set_config_option"
    ) {
      if (this.pendingChange) throw new ProtocolError(-32600, "Session setup is in progress.");
      const selection = this.selection(method, params);
      if (
        this.activeTurn &&
        (selection.kind === "model" || this.activeTurn.opened.session.id !== selection.sessionId)
      )
        this.requireIdle();
      const opened = this.sessions.get(selection.sessionId);
      return {
        result: await this.change(async () => {
          await applySessionSelection(opened, selection);
          await this.publishContext(opened);
          if (selection.kind === "mode") notifyPermissionContextChanged();
          if (selection.kind === "fastMode") this.queueRefresh(() => this.refreshDefaults());
          const configOptions = await sessionOptions(opened, version);
          await this.client.notify("session/update", {
            sessionId: selection.sessionId,
            update: { sessionUpdate: "config_option_update", configOptions },
          });
          if (version === 1 && selection.kind === "mode")
            await this.client.notify("session/update", {
              sessionId: selection.sessionId,
              update: {
                sessionUpdate: "current_mode_update",
                currentModeId: opened.broker.read().permissionMode,
              },
            });
          const signInsMeta = sessionSignInsMeta(opened);
          const meta = Object.keys(signInsMeta).length > 0 ? { _meta: signInsMeta } : {};
          return method === "session/set_config_option" ? { configOptions, ...meta } : meta;
        }),
      };
    }
    if (method === "session/new") {
      const setup = parseParams(newSessionParams, params);
      let opened: OpenSession | undefined;
      return {
        result: await this.changeSession(async () => {
          opened = await this.sessions.create(setup);
          this.activity.watch(opened);
          this.settings.follow(opened);
          return {
            sessionId: opened.session.id,
            ...(await sessionResponse(opened, version)),
          };
        }),
        afterResponse: () => this.contextOnOpen(opened),
      };
    }
    if (method === "session/load" || method === "session/resume" || method === "session/fork") {
      const input = parseParams(resumeSessionParams, params);
      let opened: OpenSession | undefined;
      return {
        result: await this.changeSession(async () => {
          opened =
            method === "session/fork"
              ? await this.sessions.fork(input.sessionId, input)
              : await this.sessions.resume(input.sessionId, input);
          this.activity.watch(opened);
          this.settings.follow(opened);
          if (method === "session/load" || (method === "session/resume" && input.replayFrom))
            await replayConversation({
              sessionId: opened.session.id,
              cwd: opened.session.cwd,
              version,
              client: this.client,
            });
          return {
            ...(method === "session/fork" ? { sessionId: opened.session.id } : {}),
            ...(await sessionResponse(opened, version, await renamedTitleMeta(opened))),
          };
        }),
        afterResponse: () => this.contextOnOpen(opened),
      };
    }
    throw new ProtocolError(-32601, `Method not found: ${method}`);
  }

  /** Tells the client how full a session's context window is, unless it already knows. */
  private async publishContext(opened: OpenSession, again = false): Promise<void> {
    const update = opened.context.update({ again });
    if (update)
      await this.client.notify("session/update", { sessionId: opened.session.id, update });
  }

  /** A session the client opened learns its reading once its reply is out. */
  private contextOnOpen(opened: OpenSession | undefined): void {
    if (!opened || this.stopping) return;
    void this.publishContext(opened, true).catch((error: unknown) => {
      process.stderr.write(
        `ACP context reading: ${error instanceof Error ? error.message : "Reading failed"}\n`,
      );
    });
  }

  private selection(method: string, params: unknown): SessionSelection & { sessionId: string } {
    if (method === "session/set_mode") {
      const input = parseParams(modeParams, params);
      return { sessionId: input.sessionId, kind: "mode", value: input.modeId };
    }
    if (method === "session/set_model") {
      const input = parseParams(modelParams, params);
      return { sessionId: input.sessionId, ...modelSelection(input.modelId, input._meta) };
    }
    const input = parseParams(configParams, params);
    if (input.type === "boolean")
      return { sessionId: input.sessionId, kind: input.configId, value: input.value };
    if (input.configId === "model")
      return { sessionId: input.sessionId, ...modelSelection(input.value, input._meta) };
    return { sessionId: input.sessionId, kind: input.configId, value: input.value };
  }

  notification(method: string, params: unknown): void {
    if (method === "_otherside/dictation_audio") {
      this.dictation.audio(params);
      return;
    }
    if (method !== "session/cancel") return;
    const { sessionId } = parseParams(sessionParams, params);
    if (this.activeTurn?.opened.session.id === sessionId) this.activeTurn.cancel();
  }

  private steerTurn(sessionId: string): SessionTurn {
    const opened = this.sessions.get(sessionId);
    const turn = this.activeTurn;
    if (!turn || turn.opened !== opened)
      throw new ProtocolError(-32600, "There is no active turn; send a session/prompt instead.");
    turn.steering.requireActive();
    return turn;
  }

  private requireIdle(): void {
    if (this.activeTurn || this.pendingChange)
      throw new ProtocolError(
        -32600,
        "Another session operation is active; cancel it or wait for idle.",
      );
  }

  private changeSession(operation: () => Promise<ProtocolObject>): Promise<ProtocolObject> {
    this.requireIdle();
    return this.change(operation);
  }

  private async change(operation: () => Promise<ProtocolObject>): Promise<ProtocolObject> {
    this.pendingChange = Promise.resolve().then(operation);
    try {
      return await this.pendingChange;
    } finally {
      this.pendingChange = null;
      this.reloadTrustWhenIdle();
    }
  }

  async close(): Promise<void> {
    this.stopping = true;
    this.conversation.close();
    this.dictation.close();
    await this.activity.close();
    await this.accounts.close();
    await this.settings.close();
    await this.extensions.close();
    this.stopUsageChanges();
    this.usageUpdates.close();
    this.stopCredentialChanges();
    this.stopSettingsChanges();
    this.stopSettingsWatch();
    await this.configurationRefresh;
    const turn = this.activeTurn;
    if (turn) {
      turn.cancel();
      turn.start();
      await turn.done.catch((error: unknown) =>
        process.stderr.write(
          `ACP shutdown: ${error instanceof Error ? error.message : "Turn failed"}\n`,
        ),
      );
    }
    await this.pendingChange?.catch((error: unknown) => {
      process.stderr.write(
        `ACP setup shutdown: ${error instanceof Error ? error.message : "Session setup failed"}\n`,
      );
    });
    await this.sessions.closeAll();
  }
}
