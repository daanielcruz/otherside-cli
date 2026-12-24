import type { SpokenVoice } from "@/engine/contract/voice-conversation.ts";
import { ANTHROPIC_SPOKEN_LANGUAGES, type SpokenLanguage } from "./spoken-languages.ts";

/**
 * The style a voice is stored as: its key's last part, "suave" for "pt-BR-suave" and "buttery"
 * for "buttery", so a style chosen before every language was listed still names its voice.
 */
function styleOf(voiceKey: string): string {
  return voiceKey.slice(voiceKey.lastIndexOf("-") + 1);
}

function voicesOf(language: SpokenLanguage): SpokenVoice[] {
  return language.voices.map((voice) => ({
    language: language.code,
    languageLabel: language.name,
    style: styleOf(voice.id),
    label: voice.name,
    voice: voice.id,
  }));
}

/** Every voice of every language the service speaks a call in, in its order. */
export const ANTHROPIC_VOICES: readonly SpokenVoice[] =
  ANTHROPIC_SPOKEN_LANGUAGES.flatMap(voicesOf);
