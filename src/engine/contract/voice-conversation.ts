import type { ConversationProvider } from "@/engine/voice/conversation/contract.ts";
import type { SpokenHistoryLine } from "@/engine/voice/conversation-history.ts";
import type { SignInOverride } from "@/kernel/std/types/request.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

/** The session a conversation joins; the coding model is named only to its own provider. */
export interface ConversationOpening {
  sessionId: string;
  signInOverride?: SignInOverride | undefined;
  /** The folder the session works in, for a voice that is told where the project is. */
  projectFolder: string;
  model?: string | undefined;
  effort?: string | undefined;
  voice?: string | undefined;
  /** The BCP-47 tag the call is spoken in; absent leaves the choice to the provider. */
  language?: string | undefined;
  playbackSpeed?: number | undefined;
  /** What the session's user and model said so far, oldest first, for a voice that is told of it. */
  history?: () => ReadonlyArray<SpokenHistoryLine>;
}

/** What a conversation on the provider lets the user change while it runs. */
export interface VoiceConversationControls {
  /** Playback speeds the provider's wire carries, as rates; empty when it has none. */
  readonly speeds: readonly number[];
}

/** One voice a provider speaks a language in, as the settings offer it and its wire names it. */
export interface SpokenVoice {
  /**
   * The BCP-47 tag the voice speaks. A call in a region the provider does not list is spoken
   * with the voices of the same language listed without a region; a language named without a
   * region and not listed so is spoken with the voices of its first listed region.
   */
  readonly language: string;
  /** The language's name as the provider shows it; absent, the settings name it from its tag. */
  readonly languageLabel?: string;
  /** The style's name in the settings, unique within its language. */
  readonly style: string;
  readonly label: string;
  readonly description?: string;
  /** The voice's key on the provider's wire. */
  readonly voice: string;
}

export const VOICE_SPEED_MODES = ["native", "local", "fixed"] as const;
export type VoiceSpeedMode = (typeof VOICE_SPEED_MODES)[number];

/** A provider that can hold a spoken conversation, with what it needs signed in. */
export interface VoiceConversationCapability {
  /** Whether the stored sign-in can hold a conversation. */
  readonly ready: (credentials: CredentialsBundle | null) => boolean;
  readonly controls: VoiceConversationControls;
  /** Where speaking speed is applied for calls on this provider. */
  readonly speedMode: VoiceSpeedMode;
  /** The voices a call can start with, by language; given, settings offer a language and its styles. */
  readonly spokenVoices?: readonly SpokenVoice[];
  readonly open: (opening: ConversationOpening) => Promise<ConversationProvider>;
}
