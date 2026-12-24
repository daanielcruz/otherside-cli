import { providerEndpoint } from "@/devtools/config.ts";
import type { ConversationOpening } from "@/engine/contract/voice-conversation.ts";
import type { KeptHttp2Connection } from "@/engine/transport/http2-kept-connection.ts";
import {
  type ConversationProvider,
  ConversationRefusal,
} from "@/engine/voice/conversation/contract.ts";
import type { SpokenHistoryLine } from "@/engine/voice/conversation-history.ts";
import { asEffortLevel } from "@/kernel/std/types/effort.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { resolveVoiceSpeed } from "@/kernel/std/types/voice-speed.ts";
import { currentTokens, resolveProjectId } from "../auth.ts";
import { resolveAntigravityModel } from "../models.ts";
import { turnIds } from "../turn.ts";
import { readVoiceFacts, type VoiceFacts } from "./service.ts";
import { MICROPHONE_FRAME_MILLISECONDS, VoiceSession } from "./session.ts";
import { signInName, VOICE_CONNECTION } from "./voice-connection.ts";
import { MICROPHONE_SAMPLE_RATE, modelNumber, resolveVoiceName } from "./wire.ts";

const VOICE_ORIGIN_FALLBACK = "https://aicode.googleapis.com";

/** Set to `off`, the conversation runs without the transcription stream beside it. */
export const TRANSCRIPTION_SWITCH = "OTHERSIDE_GEMINI_VOICE_TRANSCRIPTION";
/** Set to `on`, the voice is asked to speak of the work while it runs. */
export const SPEAK_PROGRESS_SWITCH = "OTHERSIDE_GEMINI_VOICE_SPEAK_PROGRESS";

export const VOICE_NOT_OFFERED = "Antigravity voice is not turned on for this account.";

export interface GeminiConversationOptions extends ConversationOpening {
  /** Reads what the service says about voice; tests answer from a fixture. */
  readFacts?: (accessToken: string, project: string, signal: AbortSignal) => Promise<VoiceFacts>;
  /** The connection the voice stream opens on; the process's own unless a test brings one. */
  connection?: KeptHttp2Connection;
}

function switchIs(name: string, value: string): boolean {
  return process.env[name]?.trim().toLowerCase() === value;
}

/** The session's coding model as the service numbers it, when it is one of this provider's. */
function planModel(model: string | undefined, effort: string | undefined): number | null {
  if (model === undefined) return null;
  try {
    return modelNumber(resolveAntigravityModel(model, asEffortLevel(effort)).modelEnum);
  } catch {
    return null;
  }
}

/**
 * A spoken conversation on the session: asked of the service only while it turns voice on
 * for the account, opened with the identity this provider always presents, and ended by a
 * refusal with the service's own words. Nothing is retried under another shape.
 */
export function geminiConversationProvider(
  options: GeminiConversationOptions,
): ConversationProvider {
  return {
    label: providerDisplayName("antigravity"),
    reportsInterruptions: true,
    outgoing: {
      encoding: "pcm16",
      sampleRate: MICROPHONE_SAMPLE_RATE,
      frameMilliseconds: MICROPHONE_FRAME_MILLISECONDS,
    },
    async open(listener, signal) {
      signal.throwIfAborted();
      const tokens = await currentTokens();
      const project = await resolveProjectId(tokens, undefined, signal);
      const facts = await (options.readFacts ?? readVoiceFacts)(
        tokens.accessToken,
        project,
        signal,
      );
      if (!facts.enabled) throw new ConversationRefusal(VOICE_NOT_OFFERED);
      const ids = turnIds(options.sessionId);
      const transcriptionModel = switchIs(TRANSCRIPTION_SWITCH, "off")
        ? null
        : facts.transcriptionModel;
      const language = options.language?.trim() || undefined;
      const session = new VoiceSession({
        origin: providerEndpoint("antigravity", "voice", VOICE_ORIGIN_FALLBACK),
        accessToken: tokens.accessToken,
        signIn: signInName(tokens),
        connection: options.connection ?? VOICE_CONNECTION,
        setup: {
          conversationId: ids.conversationId,
          voice: resolveVoiceName(options.voice),
          planModel: planModel(options.model, options.effort),
          playbackSpeed: resolveVoiceSpeed(options.playbackSpeed),
          sendsUserTranscript: transcriptionModel !== null,
          speakProgress: switchIs(SPEAK_PROGRESS_SWITCH, "on"),
          ...(language ? { language } : {}),
        },
        trajectoryId: ids.trajectoryId,
        catalog: facts.catalog,
        transcriptionModel,
        history: () => writtenHistory(options),
        listener,
      });
      await session.untilListening(signal);
      return session;
    },
  };
}

/** The session's active written history: nothing spoken earlier and nothing replaced by compaction. */
function writtenHistory(options: GeminiConversationOptions): SpokenHistoryLine[] {
  return (options.history?.() ?? []).filter((line) => !line.spoken && !line.beforeCompaction);
}
