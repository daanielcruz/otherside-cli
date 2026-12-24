import type { SpokenVoice } from "@/engine/contract/voice-conversation.ts";

export interface CodexVoiceEntry {
  readonly voice: string;
  readonly name: string;
  readonly description: string | null;
  readonly accent: string;
}

export const CODEX_VOICES = [
  {
    voice: "rio",
    name: "Rio",
    description: "Warm, welcoming, and helpful",
    accent: "Brazilian Portuguese",
  },
  {
    voice: "viola",
    name: "Viola",
    description: "Light, spontaneous, and curious",
    accent: "Brazilian Portuguese",
  },
  {
    voice: "juniper",
    name: "Juniper",
    description: "Open and upbeat",
    accent: "American English",
  },
  {
    voice: "cove",
    name: "Cove",
    description: "Composed and direct",
    accent: "American English",
  },
  {
    voice: "maple",
    name: "Maple",
    description: "Cheerful and candid",
    accent: "American English",
  },
  {
    voice: "breeze",
    name: "Breeze",
    description: "Animated and earnest",
    accent: "American English",
  },
  {
    voice: "glimmer",
    name: "Sol",
    description: "Savvy and relaxed",
    accent: "American English",
  },
  {
    voice: "ember",
    name: "Ember",
    description: "Confident and optimistic",
    accent: "American English",
  },
  {
    voice: "bubbie",
    name: "Bubbie",
    description: null,
    accent: "American English",
  },
  {
    voice: "orbit",
    name: "Spruce",
    description: "Calm and affirming",
    accent: "American English",
  },
  {
    voice: "faro",
    name: "Faro",
    description: "Argentinian Spanish male",
    accent: "Argentinian Spanish",
  },
  {
    voice: "tonada",
    name: "Tonada",
    description: "Argentinian Spanish female",
    accent: "Argentinian Spanish",
  },
  {
    voice: "vale",
    name: "Vale",
    description: "Bright and inquisitive",
    accent: "British English",
  },
  {
    voice: "fathom",
    name: "Arbor",
    description: "Easygoing and versatile",
    accent: "British English",
  },
  {
    voice: "rivage",
    name: "Rivage",
    description: "French male",
    accent: "French",
  },
  {
    voice: "aube",
    name: "Aube",
    description: "French female",
    accent: "French",
  },
  {
    voice: "miko",
    name: "Miko",
    description: "German male",
    accent: "German",
  },
  {
    voice: "sonna",
    name: "Sonna",
    description: "German female",
    accent: "German",
  },
  {
    voice: "leher",
    name: "Leher",
    description: "Hindi female",
    accent: "Hindi",
  },
  {
    voice: "neer",
    name: "Neer",
    description: "Hindi male",
    accent: "Hindi",
  },
  {
    voice: "himari",
    name: "Himari",
    description: "Japanese female",
    accent: "Japanese",
  },
  {
    voice: "rindo",
    name: "Rindō",
    description: "Japanese male",
    accent: "Japanese",
  },
  {
    voice: "haetsal",
    name: "Haetsal",
    description: "Korean female",
    accent: "Korean",
  },
  {
    voice: "hanul",
    name: "Hanul",
    description: "Korean male",
    accent: "Korean",
  },
  {
    voice: "tinta",
    name: "Tinta",
    description: "Mexican Spanish female",
    accent: "Mexican Spanish",
  },
  {
    voice: "arrullo",
    name: "Arrullo",
    description: "Mexican Spanish male",
    accent: "Mexican Spanish",
  },
] as const satisfies readonly CodexVoiceEntry[];

export type CodexVoice = (typeof CODEX_VOICES)[number]["voice"];

export const DEFAULT_VOICE: CodexVoice = "cove";

const CODEX_VOICE_SET: ReadonlySet<string> = new Set(CODEX_VOICES.map((entry) => entry.voice));

export function isCodexVoice(value: unknown): value is CodexVoice {
  return typeof value === "string" && CODEX_VOICE_SET.has(value);
}

export function resolveCodexVoice(value: unknown): CodexVoice {
  return isCodexVoice(value) ? value : DEFAULT_VOICE;
}

const ACCENT_LANGUAGES: Readonly<Record<CodexVoiceEntry["accent"], string>> = {
  "American English": "en-US",
  "British English": "en-GB",
  "Argentinian Spanish": "es-AR",
  "Mexican Spanish": "es-MX",
  "Brazilian Portuguese": "pt-BR",
  French: "fr",
  German: "de",
  Hindi: "hi",
  Japanese: "ja",
  Korean: "ko",
};

/** Every voice under the language it speaks, as the settings offer them. */
export const CODEX_SPOKEN_VOICES: readonly SpokenVoice[] = CODEX_VOICES.flatMap((entry) => {
  const language = ACCENT_LANGUAGES[entry.accent];
  if (language === undefined) return [];
  return [
    {
      language,
      style: entry.voice,
      label: entry.name,
      voice: entry.voice,
      ...(entry.description ? { description: entry.description } : {}),
    },
  ];
});
