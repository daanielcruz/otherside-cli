import { getProviderConfig, listProviderConfigs } from "@/engine/contract/registry.ts";
import type { VoiceConversationCapability } from "@/engine/contract/voice-conversation.ts";
import { jobProviderTarget, resolveJob } from "@/engine/model/jobs/resolve.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

/** Which provider a spoken conversation uses for this session, or what is needed first. */
export type ConversationRoute =
  | {
      kind: "ready";
      provider: ProviderId;
      signInId?: string | null;
      reason: "session" | "fallback";
    }
  /** First time only: the user confirms one of these, which becomes the conversation fallback. */
  | { kind: "confirm"; candidates: ProviderId[] }
  /** No signed-in provider can hold one; these could, once signed in. */
  | { kind: "unavailable"; capable: ProviderId[] };

export interface ConversationRouteInput {
  sessionProvider: ProviderId;
  sessionId?: string | undefined;
  config: UserConfig;
  credentials: CredentialsBundle | null;
}

export function voiceConversationCapability(
  provider: ProviderId,
): VoiceConversationCapability | undefined {
  return getProviderConfig(provider)?.voiceConversation;
}

/** Every provider that declares it can hold a spoken conversation, signed in or not. */
export function conversationCapableProviders(): ProviderId[] {
  return listProviderConfigs()
    .filter((config) => config.voiceConversation !== undefined)
    .map((config) => config.provider.id);
}

function canHold(provider: ProviderId, credentials: CredentialsBundle | null): boolean {
  return voiceConversationCapability(provider)?.ready(credentials) === true;
}

/**
 * The first choice of the voice conversation job that can hold one now: the session's own
 * provider, or a fixed provider of the list; else, the first time, a confirmation among the
 * signed-in providers that can.
 */
export function resolveConversationRoute(input: ConversationRouteInput): ConversationRoute {
  const { sessionProvider, sessionId, config, credentials } = input;
  const resolution = resolveJob("voiceConversation", {
    session: { provider: sessionProvider, model: "" },
    sessionId,
    config,
    credentials,
  });
  const line = resolution.lines[resolution.uses];
  const target = jobProviderTarget(resolution);
  if (line?.status === "ready" && target !== null) {
    return {
      kind: "ready",
      provider: target.provider,
      ...(target.signInId !== undefined ? { signInId: target.signInId } : {}),
      reason: line.follows ? "session" : "fallback",
    };
  }
  const capable = conversationCapableProviders();
  const candidates = capable.filter((provider) => canHold(provider, credentials));
  return candidates.length > 0 ? { kind: "confirm", candidates } : { kind: "unavailable", capable };
}

/** The refusal when nothing signed in can hold a conversation. */
export function conversationUnavailableMessage(capable: readonly ProviderId[]): string {
  if (capable.length === 0) return "No provider can hold a spoken conversation.";
  const names = new Intl.ListFormat("en", { type: "disjunction" }).format(
    capable.map(providerDisplayName),
  );
  return `Spoken conversation needs ${names} signed in.`;
}

/** The first-time question, naming the provider that will be used. */
export function conversationConfirmQuestion(
  candidate: ProviderId,
  sessionProvider: ProviderId,
): string {
  return `${providerDisplayName(sessionProvider)} cannot hold a spoken conversation. Use ${providerDisplayName(candidate)} for spoken conversations from now on?`;
}
