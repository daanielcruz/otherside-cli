import type { z } from "zod";
import { findModel, parseQualifiedRoute } from "@/engine/model/catalog.ts";
import { listOutputStyles } from "@/engine/output-styles/loader.ts";
import { appendRecord } from "@/engine/session/append.ts";
import { nowIso } from "@/engine/session/record/schema.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { subscribe as subscribeUsage } from "@/engine/session/usage/limits.ts";
import {
  providerModelFacts,
  SETTING_GROUP_PAGES,
  SETTING_PAGES,
  type Setting,
  type SettingEffect,
  SettingRefusal,
  type SettingsContext,
  saveSettingChange,
  settingChange,
  settingsFor,
} from "@/engine/settings/index.ts";
import { listConversationDevices } from "@/engine/voice/conversation/device-listing.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { onSettingsChanged } from "@/kernel/config/settings-watch.ts";
import type { AudioDeviceList } from "@/kernel/std/types/audio-device.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { loadAll, subscribeCredentialChanges } from "@/kernel/storage/credentials.ts";
import { startAgentConfigSubscriber } from "@/store/subscribers/agent-config.ts";
import { CoalescedUpdate } from "./protocol/coalesced-update.ts";
import { invalidParams, parseParams } from "./protocol/errors.ts";
import { settingsParams, settingsUpdateParams } from "./protocol/schema.ts";
import type { ProtocolClient, ProtocolObject, ProtocolVersion } from "./protocol/types.ts";
import type { SessionInventory } from "./session/index.ts";
import type { OpenSession } from "./session/types.ts";

/** A connection has no session and so no project: it reads and writes the user's own settings. */
async function connectionContext(
  anchor: ProviderModelRoute | null,
  audioDevices: AudioDeviceList | null,
): Promise<SettingsContext> {
  return {
    config: loadConfigSync(),
    credentials: await loadAll(),
    outputStyles: listOutputStyles(null),
    audioDevices,
    ...(anchor ? { anchor } : {}),
  };
}

/** The pages in order, each with its groups in order, as a reader names them. */
function settingPages() {
  return SETTING_PAGES.map(({ id, label }) => ({
    id,
    label,
    groups: Object.entries(SETTING_GROUP_PAGES)
      .filter(([, page]) => page === id)
      .map(([group]) => group),
  }));
}

function anchorRoute(anchor: string | undefined): ProviderModelRoute | null {
  if (anchor === undefined) return null;
  const route = parseQualifiedRoute(anchor);
  const model = route ? findModel(route) : undefined;
  if (!route || model?.provider !== route.provider)
    return invalidParams(`No provider offers ${anchor}.`);
  return { provider: route.provider, model: model.id };
}

function settingsInput<T>(schema: z.ZodType<T>, params: unknown): T {
  try {
    return parseParams(schema, params);
  } catch {
    return invalidParams("Invalid settings parameters.");
  }
}

export class AcpSettings {
  private published: string | null = null;
  /** The session the client last asked the job rows to resolve for. */
  private anchor: ProviderModelRoute | null = null;
  /**
   * The devices the client was last shown. Listing them blocks on the audio system,
   * so only a client's request lists them again; announcements reuse this list.
   */
  private audioDevices: AudioDeviceList | null | undefined;
  private publishing: Promise<void> = Promise.resolve();
  private stopping = false;
  private readonly stopCredentialChanges: () => void;
  private readonly stopSettingsChanges: () => void;
  /** A route's status follows its provider's quota. */
  private readonly stopUsageChanges: () => void;
  /** Open sessions following language changes, as the terminal's agent does. */
  private readonly following = new Map<string, () => void>();
  private readonly updates = new CoalescedUpdate(() => {
    this.publishing = this.publishing
      .then(() => this.publish())
      .catch((error: unknown) => {
        process.stderr.write(
          `ACP settings: ${error instanceof Error ? error.message : "Publication failed"}\n`,
        );
      });
  });

  constructor(
    private readonly client: ProtocolClient,
    private readonly sessions: SessionInventory,
    private readonly version: () => ProtocolVersion | null,
  ) {
    this.stopCredentialChanges = subscribeCredentialChanges(() => this.changed());
    this.stopSettingsChanges = onSettingsChanged(() => this.changed());
    this.stopUsageChanges = subscribeUsage(() => this.changed());
  }

  async list(params: unknown): Promise<{ settings: Setting[] } & ProtocolObject> {
    const { anchor, describe } = settingsInput(settingsParams, params ?? {});
    this.anchor = anchorRoute(anchor);
    this.audioDevices = await listConversationDevices();
    const settings = settingsFor(await this.context());
    this.published = JSON.stringify(settings);
    if (!describe) return { settings };
    return { settings, pages: settingPages(), providerModels: providerModelFacts() };
  }

  async update(params: unknown): Promise<Record<string, never>> {
    const { id, value } = settingsInput(settingsUpdateParams, params);
    const change = settingChange(await this.context(), id, value);
    if (change instanceof SettingRefusal)
      invalidParams(change.message, { setting: change.settingId });
    await saveSettingChange(change);
    if (change.effect) await this.applyToOpenSessions(change.effect);
    this.changed();
    return {};
  }

  follow(opened: OpenSession): void {
    this.following.get(opened.session.id)?.();
    this.following.set(opened.session.id, startAgentConfigSubscriber(opened.agent));
  }

  unfollow(sessionId: string): void {
    this.following.get(sessionId)?.();
    this.following.delete(sessionId);
  }

  /** What the terminal applies to its own session at once, applied to every open one it concerns. */
  private async applyToOpenSessions(effect: SettingEffect): Promise<void> {
    for (const opened of this.sessions.values()) {
      opened.broker.dispatch({ kind: "set_multi_provider", enabled: effect.enabled });
      await appendRecord(
        opened.session,
        sessionMetaFromBrokerState(opened.session, opened.broker.read(), nowIso()),
      );
    }
  }

  private async context(): Promise<SettingsContext> {
    if (this.audioDevices === undefined) this.audioDevices = await listConversationDevices();
    return connectionContext(this.anchor, this.audioDevices);
  }

  private changed(): void {
    if (!this.stopping && this.version() !== null) this.updates.schedule();
  }

  /** Sends the complete list when it differs from the one the client last received. */
  private async publish(): Promise<void> {
    if (this.stopping) return;
    const settings = settingsFor(await this.context());
    const frame = JSON.stringify(settings);
    if (this.stopping || frame === this.published) return;
    this.published = frame;
    await this.client.notify("_otherside/settings_changed", { settings });
  }

  async close(): Promise<void> {
    this.stopping = true;
    this.updates.close();
    this.stopCredentialChanges();
    this.stopSettingsChanges();
    this.stopUsageChanges();
    for (const stop of this.following.values()) stop();
    this.following.clear();
    await this.publishing;
  }
}
