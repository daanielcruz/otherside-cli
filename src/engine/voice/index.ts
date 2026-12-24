import {
  isSessionSignInStop,
  resolveSessionSignIn,
  type SessionSignInRef,
} from "@/engine/accounts/session-sign-in.ts";
import { extraSignInJobGap } from "@/engine/model/jobs/jobs.ts";
import { providerJobFor, providerJobTargetFor } from "@/engine/model/jobs/resolve.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { ProviderId, VoiceProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isVoiceProviderId, voiceProviderLabel } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  hasCredential,
  resolveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";

export interface VoiceTranscriberCallbacks {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
}

export interface VoiceTranscriber {
  readonly sampleRate: number;
  send(chunk: Buffer): void;
  finish(): Promise<string>;
  cancel(): void;
}

/** Optional transport options shared across providers. */
export interface VoiceConnectOptions {
  /** Resolved wire language code, or null/omit for server auto-detect where supported. */
  language?: string | null;
  /** The session the dictation is for; its sign-in of the voice provider signs the connection. */
  session?: SessionSignInRef;
}

const SAMPLE_RATES: Record<VoiceProviderId, number> = {
  anthropic: 16_000,
  codex: 24_000,
  xai: 16_000,
  antigravity: 16_000,
};

export { voiceProviderLabel };

export function voiceSampleRate(provider: VoiceProviderId): number {
  return SAMPLE_RATES[provider];
}

/**
 * Why the sign-in in use cannot connect the provider's transcriber, or null when it can.
 * Anthropic's transcriber takes only the subscription sign-in.
 */
export function voiceSignInGap(
  provider: VoiceProviderId,
  credentials: CredentialsBundle | null,
  signInRef?: SessionSignInRef,
): string | null {
  if (signInRef) {
    try {
      const resolved = resolveSessionSignIn(signInRef, provider);
      if (resolved.kind === "extra") {
        return extraSignInJobGap("dictation", provider, resolved.entry.kind);
      }
    } catch (error) {
      if (isSessionSignInStop(error)) return error.message;
      throw error;
    }
  }
  if (provider !== "anthropic")
    return hasCredential(credentials, provider)
      ? null
      : `${voiceProviderLabel(provider)} is not signed in.`;
  const lane = resolveAnthropicSignIn(credentials)?.lane;
  if (lane === "oauth") return null;
  if (lane === "api_key")
    return "Anthropic dictation needs the subscription sign-in; an API key cannot dictate.";
  if (lane === "bedrock")
    return "Anthropic dictation needs the subscription sign-in; Amazon Bedrock cannot dictate.";
  return `${voiceProviderLabel(provider)} is not signed in.`;
}

export interface VoiceProviderTarget {
  provider: VoiceProviderId;
  signInId?: string | null;
}

export function resolveVoiceTarget(
  config: UserConfig,
  currentProvider: ProviderId | string,
  sessionId?: string,
): VoiceProviderTarget | null {
  const target = providerJobTargetFor("dictation", currentProvider, config, sessionId);
  if (!target || !isVoiceProviderId(target.provider)) return null;
  return {
    provider: target.provider,
    ...(target.signInId !== undefined ? { signInId: target.signInId } : {}),
  };
}

export function resolveVoiceProvider(
  config: UserConfig,
  currentProvider: ProviderId | string,
): VoiceProviderId | null {
  const provider = providerJobFor("dictation", currentProvider, config);
  return isVoiceProviderId(provider) ? provider : null;
}

export async function connectVoiceTranscriber(
  provider: VoiceProviderId,
  callbacks: VoiceTranscriberCallbacks,
  signal?: AbortSignal,
  options?: VoiceConnectOptions,
): Promise<VoiceTranscriber> {
  switch (provider) {
    case "anthropic":
      return (await import("@/engine/providers/anthropic/voice.ts")).connectVoice(
        callbacks,
        signal,
        options,
      );
    case "codex":
      return (await import("@/engine/providers/codex/voice.ts")).connectVoice(
        callbacks,
        signal,
        options,
      );
    case "xai":
      return (await import("@/engine/providers/xai/voice.ts")).connectVoice(
        callbacks,
        signal,
        options,
      );
    case "antigravity":
      return (await import("@/engine/providers/antigravity/voice.ts")).connectVoice(
        callbacks,
        signal,
      );
  }
}
