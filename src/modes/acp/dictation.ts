import { signInOverrideRef } from "@/engine/accounts/session-sign-in.ts";
import { providerJobResolution } from "@/engine/model/jobs/resolve.ts";
import {
  connectVoiceTranscriber,
  resolveVoiceTarget,
  type VoiceTranscriber,
  voiceProviderLabel,
  voiceSampleRate,
  voiceSignInGap,
} from "@/engine/voice/index.ts";
import {
  dictationLanguageClampMessage,
  dictationLanguageFallbackMessage,
  routeDictationLanguage,
} from "@/engine/voice/language.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { type ProviderId, type VoiceProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { loadAll } from "@/kernel/storage/credentials.ts";
import { catalogSelection } from "./catalog.ts";
import { MAX_DICTATION_CHUNK_BYTES } from "./protocol/constants.ts";
import { invalidParams, ProtocolError, parseParams } from "./protocol/errors.ts";
import { dictationAudioParams, dictationParams, dictationTargetParams } from "./protocol/schema.ts";
import type { ProtocolClient, ProtocolObject, ProtocolReply } from "./protocol/types.ts";

type DictationUnavailable = "noProvider" | "notSignedIn";
type DictationFailure = "providerFailed" | "invalidAudio";

/** Audio held while the transcriber connects, in seconds at the rate the dictation asked for. */
const PENDING_AUDIO_SECONDS = 30;
/** Empty transcripts of shorter audio are accidental taps, not missing speech. */
const NO_SPEECH_AUDIO_MS = 2_000;
const BYTES_PER_SAMPLE = 2;

type DictationRoute =
  | {
      available: true;
      provider: VoiceProviderId;
      signInId?: string | null;
      label: string;
      language: string | undefined;
    }
  | {
      available: false;
      reason: DictationUnavailable;
      message: string;
      provider?: VoiceProviderId;
      label?: string;
    };

type DictationUpdate =
  | { kind: "partial" | "committed"; text: string }
  | { kind: "failed"; reason: DictationFailure; message: string }
  | { kind: "cancelled" };

interface Dictation {
  readonly id: string;
  readonly label: string;
  readonly sampleRate: number;
  readonly abort: AbortController;
  readonly connected: PromiseWithResolvers<VoiceTranscriber | null>;
  readonly pending: Buffer[];
  pendingBytes: number;
  receivedBytes: number;
  transcriber: VoiceTranscriber | null;
  finishing: boolean;
  ended: boolean;
  /** A failure met while a finish waits; the finish reports it instead of an update. */
  failure: { reason: DictationFailure; message: string } | null;
}

/** The terminal's choice of transcriber, for the provider a session-free caller composes for. */
async function dictationRoute(
  provider: ProviderId | undefined,
  sessionId?: string,
): Promise<DictationRoute> {
  const config = loadConfigSync();
  const current = provider ?? catalogSelection(config).route.provider;
  const target = resolveVoiceTarget(config, current, sessionId);
  if (!target)
    return {
      available: false,
      reason: "noProvider",
      message: providerJobResolution("dictation", current, config).reason,
    };
  const voice = target.provider;
  const label = voiceProviderLabel(voice);
  const signInGap = voiceSignInGap(voice, await loadAll(), {
    ...(sessionId ? { sessionId } : {}),
    ...signInOverrideRef(voice, target.signInId),
  });
  if (signInGap !== null)
    return {
      available: false,
      reason: "notSignedIn",
      message: signInGap,
      provider: voice,
      label,
    };
  return {
    available: true,
    provider: voice,
    ...(target.signInId !== undefined ? { signInId: target.signInId } : {}),
    label,
    language: config.language,
  };
}

function languageNotice(provider: VoiceProviderId, language: string | undefined) {
  const routed = routeDictationLanguage(provider, language, "");
  if (routed.fellBackFrom)
    return {
      wireCode: routed.wireCode,
      notice: dictationLanguageFallbackMessage(routed.fellBackFrom),
    };
  if (routed.clampedFrom)
    return {
      wireCode: routed.wireCode,
      notice: dictationLanguageClampMessage(routed.clampedFrom, provider),
    };
  return { wireCode: routed.wireCode };
}

function ended(): never {
  return invalidParams("That dictation has ended.", { reason: "ended" });
}

function failureMessage(error: unknown, label: string): string {
  return error instanceof Error && error.message ? error.message : `${label} could not transcribe.`;
}

/** One short dictation per connection: the client streams audio in, the agent's transcriber streams text out. */
export class AcpDictation {
  private active: Dictation | null = null;

  constructor(
    private readonly client: ProtocolClient,
    private readonly connect: typeof connectVoiceTranscriber = connectVoiceTranscriber,
  ) {}

  async status(params: unknown): Promise<ProtocolObject> {
    const { provider } = parseParams(dictationParams, params ?? {});
    const route = await dictationRoute(provider);
    if (!route.available) return route;
    return { available: true, provider: route.provider, label: route.label };
  }

  async start(params: unknown): Promise<ProtocolReply> {
    const { provider, sessionId } = parseParams(dictationParams, params ?? {});
    const route = await dictationRoute(provider, sessionId);
    if (!route.available) invalidParams(route.message, { reason: route.reason });
    if (this.active) this.end(this.active, { kind: "cancelled" });
    const sampleRate = voiceSampleRate(route.provider);
    const { wireCode, notice } = languageNotice(route.provider, route.language);
    const dictation: Dictation = {
      id: uuidv4(),
      label: route.label,
      sampleRate,
      abort: new AbortController(),
      connected: Promise.withResolvers(),
      pending: [],
      pendingBytes: 0,
      receivedBytes: 0,
      transcriber: null,
      finishing: false,
      ended: false,
      failure: null,
    };
    this.active = dictation;
    return {
      result: {
        dictationId: dictation.id,
        provider: route.provider,
        label: route.label,
        sampleRate,
        encoding: "pcm_s16le",
        maxChunkBytes: MAX_DICTATION_CHUNK_BYTES,
        ...(notice ? { notice } : {}),
      },
      // Connecting after the reply keeps every update behind the id it names.
      afterResponse: () =>
        void this.connectTranscriber(
          dictation,
          route.provider,
          wireCode,
          sessionId,
          route.signInId,
        ),
    };
  }

  audio(params: unknown): void {
    const dictation = this.active;
    if (!dictation || !isRecord(params) || params.dictationId !== dictation.id) return;
    if (dictation.finishing) return;
    const parsed = dictationAudioParams.safeParse(params);
    if (!parsed.success) {
      this.fail(dictation, "invalidAudio", "The audio is not PCM16 in chunks the agent accepts.");
      return;
    }
    const chunk = Buffer.from(parsed.data.audio, "base64");
    dictation.receivedBytes += chunk.byteLength;
    if (dictation.transcriber) {
      dictation.transcriber.send(chunk);
      return;
    }
    dictation.pending.push(chunk);
    dictation.pendingBytes += chunk.byteLength;
    if (dictation.pendingBytes > PENDING_AUDIO_SECONDS * dictation.sampleRate * BYTES_PER_SAMPLE)
      this.fail(dictation, "providerFailed", `${dictation.label} did not start transcribing.`);
  }

  async finish(params: unknown): Promise<{ text: string }> {
    const dictation = this.require(params);
    if (dictation.finishing) return ended();
    dictation.finishing = true;
    const transcriber = await dictation.connected.promise;
    this.throwFailure(dictation);
    if (!transcriber || dictation.ended) return ended();
    let text: string;
    try {
      text = (await transcriber.finish()).trim();
    } catch (error) {
      if (dictation.ended) return ended();
      this.end(dictation);
      throw new ProtocolError(-32603, failureMessage(error, dictation.label), {
        reason: "providerFailed",
      });
    }
    if (dictation.ended) return ended();
    dictation.transcriber = null;
    if (!text) this.throwFailure(dictation);
    this.end(dictation);
    if (text) return { text };
    const audioMs = (dictation.receivedBytes / (dictation.sampleRate * BYTES_PER_SAMPLE)) * 1000;
    if (audioMs > NO_SPEECH_AUDIO_MS)
      throw new ProtocolError(-32603, "No speech detected.", { reason: "noSpeech" });
    return { text: "" };
  }

  cancel(params: unknown): Record<string, never> {
    const { dictationId } = parseParams(dictationTargetParams, params);
    if (this.active?.id === dictationId) this.end(this.active);
    return {};
  }

  close(): void {
    if (this.active) this.end(this.active);
  }

  /** Ends a finishing dictation with the failure it met while the finish waited. */
  private throwFailure(dictation: Dictation): void {
    const { failure } = dictation;
    if (!failure) return;
    this.end(dictation);
    throw new ProtocolError(-32603, failure.message, { reason: failure.reason });
  }

  private require(params: unknown): Dictation {
    const { dictationId } = parseParams(dictationTargetParams, params);
    const dictation = this.active;
    if (!dictation || dictation.id !== dictationId) return ended();
    return dictation;
  }

  private async connectTranscriber(
    dictation: Dictation,
    provider: VoiceProviderId,
    language: string | null,
    sessionId: string | undefined,
    signInId?: string | null,
  ): Promise<void> {
    if (dictation.ended) return;
    try {
      const session =
        sessionId || signInId !== undefined
          ? { ...(sessionId ? { sessionId } : {}), ...signInOverrideRef(provider, signInId) }
          : undefined;
      const transcriber = await this.connect(
        provider,
        {
          onInterim: (text) => this.publish(dictation, { kind: "partial", text }),
          onFinal: (text) => this.publish(dictation, { kind: "committed", text }),
          onError: (message) => this.fail(dictation, "providerFailed", message),
        },
        dictation.abort.signal,
        { language, ...(session ? { session } : {}) },
      );
      if (dictation.ended) {
        transcriber.cancel();
        dictation.connected.resolve(null);
        return;
      }
      dictation.transcriber = transcriber;
      for (const chunk of dictation.pending.splice(0)) transcriber.send(chunk);
      dictation.pendingBytes = 0;
      dictation.connected.resolve(transcriber);
    } catch (error) {
      if (!dictation.ended)
        this.fail(dictation, "providerFailed", failureMessage(error, dictation.label));
      dictation.connected.resolve(null);
    }
  }

  private fail(dictation: Dictation, reason: DictationFailure, message: string): void {
    if (dictation.ended || dictation.failure) return;
    if (dictation.finishing) {
      dictation.failure = { reason, message };
      return;
    }
    this.end(dictation, { kind: "failed", reason, message });
  }

  private end(dictation: Dictation, update?: DictationUpdate): void {
    if (dictation.ended) return;
    if (update) this.publish(dictation, update);
    dictation.ended = true;
    if (this.active === dictation) this.active = null;
    dictation.abort.abort();
    dictation.transcriber?.cancel();
    dictation.transcriber = null;
    dictation.pending.length = 0;
    dictation.pendingBytes = 0;
    dictation.connected.resolve(null);
  }

  private publish(dictation: Dictation, update: DictationUpdate): void {
    if (dictation.ended) return;
    void this.client
      .notify("_otherside/dictation_update", { dictationId: dictation.id, update })
      .catch((error: unknown) => {
        process.stderr.write(
          `ACP dictation: ${error instanceof Error ? error.message : "Update failed"}\n`,
        );
      });
  }
}
