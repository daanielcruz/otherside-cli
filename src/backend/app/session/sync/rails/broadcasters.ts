import { remoteRecipients } from "@/backend/app/remote-audience.ts";
import { getSessionSyncStatus } from "@/backend/app/session/sync/session-status.ts";
import type { Device } from "@/backend/shared/device.ts";
import type { RealtimeChannel } from "@/backend/shared/realtime.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import { loadAll as loadCredentials } from "@/kernel/storage/credentials.ts";
import {
  fetchUsageSnapshot,
  latestContextUsageSnapshotFromSessionRecords,
  usageByProviderFromRecords,
} from "@/kernel/storage/provider-usage.ts";
import {
  buildAgentProgressBroadcast,
  buildAvailableModelsBroadcast,
  buildEncryptedEnvBroadcast,
  buildProviderQuotaBroadcast,
  buildSessionLiveBroadcast,
} from "./broadcast.ts";
import { buildPresenceBroadcast } from "./presence.ts";
import { compileAvailableModels, compilePanelCommands, sessionLivePayload } from "./snapshot.ts";

const ENC = new TextEncoder();
const SALT_LEN = 32;

export interface Broadcasters {
  availableModels(): Promise<void>;
  sessionLive(op: "upsert" | "end"): void;
  sessionStats(): void;
  providerQuota(): Promise<void>;
  presence(online: boolean): void;
  agentProgress(plaintext: string): Promise<void>;
}

export function createBroadcasters(
  getChannel: () => RealtimeChannel | null,
  device: Device,
  session: Session,
  broker: Broker,
  sessionId = session.id,
): Broadcasters {
  const availableModels = async (): Promise<void> => {
    const channel = getChannel();
    if (!channel || session.id !== sessionId) return;
    const recipients = remoteRecipients();
    if (recipients.length === 0) return;
    const credentials = await loadCredentials();
    if (session.id !== sessionId) return;
    const liveChannel = getChannel();
    if (!liveChannel) return;
    const frame = buildAvailableModelsBroadcast({
      providers: compileAvailableModels(credentials),
      panelCommands: compilePanelCommands(),
      recipients,
      senderPriv: device.priv,
      senderDeviceId: device.id,
      salt: crypto.getRandomValues(new Uint8Array(SALT_LEN)),
    });
    liveChannel.send(frame);
  };
  const sessionLive = (op: "upsert" | "end"): void => {
    const channel = getChannel();
    if (!channel) return;
    if (op === "upsert" && session.id !== sessionId) return;
    const recipients = remoteRecipients();
    if (recipients.length === 0) return;
    const payload =
      op === "end"
        ? { id: sessionId }
        : sessionLivePayload({
            device,
            session,
            sessionId,
            broker,
            sessionSyncStatus: getSessionSyncStatus(),
          });
    channel.send(
      buildSessionLiveBroadcast({
        op,
        session: payload,
        recipients,
        senderPriv: device.priv,
        senderDeviceId: device.id,
        salt: crypto.getRandomValues(new Uint8Array(SALT_LEN)),
      }),
    );
  };
  const sessionStats = (): void => {
    const channel = getChannel();
    if (!channel || session.id !== sessionId) return;
    const recipients = remoteRecipients();
    if (recipients.length === 0) return;
    const snap = latestContextUsageSnapshotFromSessionRecords(
      session.records,
      undefined,
      session.usageRecords,
    );
    if (!snap) return;
    const contextTokens =
      snap.contextTokens !== undefined
        ? snap.contextTokens
        : snap.inputTokens +
          snap.cacheCreationInputTokens +
          snap.cacheReadInputTokens +
          snap.outputTokens;
    const plaintext = ENC.encode(
      JSON.stringify({
        session_id: sessionId,
        input: snap.inputTokens,
        output: snap.outputTokens,
        cacheRead: snap.cacheReadInputTokens,
        cacheCreate: snap.cacheCreationInputTokens,
        contextTokens,
      }),
    );
    channel.send(
      buildEncryptedEnvBroadcast("session_stats", plaintext, {
        recipients,
        senderPriv: device.priv,
        senderDeviceId: device.id,
        salt: crypto.getRandomValues(new Uint8Array(SALT_LEN)),
      }),
    );
  };
  const providerQuota = async (): Promise<void> => {
    const channel = getChannel();
    if (!channel || session.id !== sessionId) return;
    const recipients = remoteRecipients();
    if (recipients.length === 0) return;
    const currentUsage = usageByProviderFromRecords([...session.records, ...session.usageRecords]);
    const snapshot = await fetchUsageSnapshot(currentUsage, {
      sessionId: session.id,
      cwd: session.cwd,
    });
    if (session.id !== sessionId) return;
    const liveChannel = getChannel();
    if (!liveChannel) return;
    liveChannel.send(
      buildProviderQuotaBroadcast({
        snapshot,
        sessionId,
        recipients,
        senderPriv: device.priv,
        senderDeviceId: device.id,
        salt: crypto.getRandomValues(new Uint8Array(SALT_LEN)),
      }),
    );
  };
  const presence = (online: boolean): void => {
    const channel = getChannel();
    if (!channel) return;
    const recipients = remoteRecipients();
    if (recipients.length === 0) return;
    try {
      channel.send(
        buildPresenceBroadcast({
          kind: "cli",
          online,
          recipients,
          senderPriv: device.priv,
          senderDeviceId: device.id,
          salt: crypto.getRandomValues(new Uint8Array(SALT_LEN)),
        }),
      );
    } catch {}
  };
  const agentProgress = (plaintext: string): Promise<void> => {
    const channel = getChannel();
    if (!channel) return Promise.resolve();
    const recipients = remoteRecipients();
    if (recipients.length === 0) return Promise.resolve();
    try {
      channel.send(
        buildAgentProgressBroadcast({
          plaintext: ENC.encode(plaintext),
          recipients,
          senderPriv: device.priv,
          senderDeviceId: device.id,
          salt: crypto.getRandomValues(new Uint8Array(SALT_LEN)),
        }),
      );
    } catch {}
    return Promise.resolve();
  };

  return { availableModels, sessionLive, sessionStats, providerQuota, presence, agentProgress };
}
