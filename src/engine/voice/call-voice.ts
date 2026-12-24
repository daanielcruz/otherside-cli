import type { SpokenVoice } from "@/engine/contract/voice-conversation.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { primaryLanguage, spokenLanguageTag } from "@/kernel/std/types/voice-language.ts";

export type CallVoiceSettings = Pick<UserConfig, "language" | "voiceLanguage" | "voiceStyle">;

/**
 * The language a call is spoken in: the one chosen for calls, else the interface language
 * when it is written as a tag. Undefined leaves the choice to the provider.
 */
export function callLanguage(
  settings: Pick<CallVoiceSettings, "language" | "voiceLanguage">,
): string | undefined {
  return spokenLanguageTag(settings.voiceLanguage) ?? spokenLanguageTag(settings.language);
}

/**
 * The listed language a call in `language` is spoken with: the tag itself when listed, else
 * the same language without its region when that is listed, else, for a tag naming only a
 * language, the first listed region of it, else none.
 */
function listedLanguage(voices: readonly SpokenVoice[], language: string): string | undefined {
  const listed = [...new Set(voices.map((voice) => voice.language))];
  const primary = primaryLanguage(language);
  const named = [language, primary].find((tag) => listed.includes(tag));
  if (named !== undefined || language !== primary) return named;
  return listed.find((tag) => primaryLanguage(tag) === language);
}

/**
 * The language a call opens in on a provider listing `voices`: the listed language its tag is
 * spoken with, else the tag itself. A provider that lists no voices opens in the tag.
 */
export function callOpeningLanguage(
  voices: readonly SpokenVoice[] | undefined,
  settings: Pick<CallVoiceSettings, "language" | "voiceLanguage">,
): string | undefined {
  const language = callLanguage(settings);
  if (language === undefined || voices === undefined) return language;
  return listedLanguage(voices, language) ?? language;
}

/** The voices of the one listed language a call in `language` is spoken with. */
export function voicesSpeaking(
  voices: readonly SpokenVoice[],
  language: string | undefined,
): readonly SpokenVoice[] {
  if (language === undefined) return [];
  const listed = listedLanguage(voices, language);
  return voices.filter((voice) => voice.language === listed);
}

/** The chosen style's voice when it speaks the call's language; a style of another language is none. */
export function callVoice(
  voices: readonly SpokenVoice[],
  settings: CallVoiceSettings,
): SpokenVoice | undefined {
  return voicesSpeaking(voices, callLanguage(settings)).find(
    (voice) => voice.style === settings.voiceStyle,
  );
}
