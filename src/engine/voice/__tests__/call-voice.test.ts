import { describe, expect, it } from "bun:test";
import type { SpokenVoice } from "@/engine/contract/voice-conversation.ts";
import {
  callLanguage,
  callOpeningLanguage,
  callVoice,
  voicesSpeaking,
} from "@/engine/voice/call-voice.ts";
import { presetVoiceSpeed, VOICE_SPEEDS } from "@/kernel/std/types/voice-speed.ts";

const VOICES: readonly SpokenVoice[] = [
  { language: "en", style: "plain", label: "Plain", voice: "wire-plain" },
  { language: "en", style: "bright", label: "Bright", voice: "wire-bright" },
  { language: "pt-BR", style: "calm", label: "Calm", voice: "pt-BR-calm" },
];

describe("callLanguage", () => {
  it("is the language chosen for calls, ahead of the interface language", () => {
    expect(callLanguage({ voiceLanguage: "en", language: "PT-BR" })).toBe("en");
  });

  it("follows the interface language when it is written as a tag", () => {
    expect(callLanguage({ language: "PT-BR" })).toBe("pt-BR");
  });

  it("is undefined when neither is a tag", () => {
    expect(callLanguage({ language: "Portuguese" })).toBeUndefined();
    expect(callLanguage({})).toBeUndefined();
  });
});

describe("voicesSpeaking", () => {
  it("lists a language's own voices", () => {
    expect(voicesSpeaking(VOICES, "pt-BR").map((voice) => voice.style)).toEqual(["calm"]);
  });

  it("gives every region of a language the voices listed without a region", () => {
    expect(voicesSpeaking(VOICES, "en-GB").map((voice) => voice.style)).toEqual([
      "plain",
      "bright",
    ]);
  });

  it("gives another region none of a region's voices", () => {
    expect(voicesSpeaking(VOICES, "pt-PT")).toEqual([]);
  });

  it("gives a language named without a region, and not listed so, its first listed region's voices", () => {
    expect(voicesSpeaking(VOICES, "pt").map((voice) => voice.language)).toEqual(["pt-BR"]);
  });

  it("lists nothing for a language with no listed voices in any region", () => {
    expect(voicesSpeaking(VOICES, "zu")).toEqual([]);
  });

  it("lists nothing when the call has no language", () => {
    expect(voicesSpeaking(VOICES, undefined)).toEqual([]);
  });

  describe("when a language is listed both with and without a region", () => {
    const SHARED: readonly SpokenVoice[] = [
      { language: "pt", style: "calm", label: "Calm", voice: "pt-BR-calm" },
      { language: "pt-BR", style: "calm", label: "Calm", voice: "pt-BR-calm" },
      { language: "pt-PT", style: "calm", label: "Calm", voice: "pt-PT-calm" },
    ];

    const languagesSpeaking = (language: string) =>
      voicesSpeaking(SHARED, language).map((voice) => voice.language);

    it("lists a listed region's voices once, without the region-less language's", () => {
      expect(languagesSpeaking("pt-BR")).toEqual(["pt-BR"]);
      expect(languagesSpeaking("pt-PT")).toEqual(["pt-PT"]);
    });

    it("lists the region-less language's voices for the bare tag", () => {
      expect(languagesSpeaking("pt")).toEqual(["pt"]);
    });

    it("gives a region that is not listed the region-less language's voices", () => {
      expect(languagesSpeaking("pt-AO")).toEqual(["pt"]);
    });
  });

  describe("when a language is listed only with regions", () => {
    const REGIONS: readonly SpokenVoice[] = [
      { language: "es-AR", style: "warm", label: "Warm", voice: "es-AR-warm" },
      { language: "en-US", style: "plain", label: "Plain", voice: "en-US-plain" },
      { language: "es-MX", style: "calm", label: "Calm", voice: "es-MX-calm" },
    ];

    const languagesSpeaking = (language: string) =>
      voicesSpeaking(REGIONS, language).map((voice) => voice.language);

    it("gives the bare language the voices of its region listed first", () => {
      expect(languagesSpeaking("es")).toEqual(["es-AR"]);
    });

    it("gives a listed region its own voices", () => {
      expect(languagesSpeaking("es-MX")).toEqual(["es-MX"]);
    });

    it("gives a region that is not listed none of another region's voices", () => {
      expect(languagesSpeaking("es-ES")).toEqual([]);
    });
  });
});

describe("callOpeningLanguage", () => {
  it("is the listed language a regional tag is spoken with", () => {
    expect(callOpeningLanguage(VOICES, { language: "en-GB" })).toBe("en");
  });

  it("is a listed tag as configured", () => {
    expect(callOpeningLanguage(VOICES, { voiceLanguage: "pt-BR" })).toBe("pt-BR");
  });

  it("is the first listed region of a language named without one", () => {
    expect(callOpeningLanguage(VOICES, { voiceLanguage: "pt" })).toBe("pt-BR");
  });

  it("is the configured tag when no listed language matches it", () => {
    expect(callOpeningLanguage(VOICES, { voiceLanguage: "pt-PT" })).toBe("pt-PT");
  });

  it("is the configured tag on a provider that lists no voices", () => {
    expect(callOpeningLanguage(undefined, { voiceLanguage: "en-GB" })).toBe("en-GB");
  });

  it("is undefined when the call has no language", () => {
    expect(callOpeningLanguage(VOICES, { language: "Portuguese" })).toBeUndefined();
  });
});

describe("callVoice", () => {
  it("is the chosen style's voice in the call's language", () => {
    expect(callVoice(VOICES, { language: "pt-br", voiceStyle: "calm" })?.voice).toBe("pt-BR-calm");
  });

  it("is none when no style is chosen", () => {
    expect(callVoice(VOICES, { voiceLanguage: "en" })).toBeUndefined();
  });

  it("is none when the chosen style belongs to another language", () => {
    expect(callVoice(VOICES, { voiceLanguage: "en", voiceStyle: "calm" })).toBeUndefined();
  });
});

describe("call speeds", () => {
  it("are one list for every provider, none past 1.5", () => {
    expect(VOICE_SPEEDS).toEqual([0.75, 1, 1.25, 1.5]);
  });

  it("open a call at the nearest preset when a speed outside them is stored", () => {
    expect(presetVoiceSpeed(2)).toBe(1.5);
    expect(presetVoiceSpeed(1.75)).toBe(1.5);
    expect(presetVoiceSpeed(1.25)).toBe(1.25);
    expect(presetVoiceSpeed(0.5)).toBe(0.75);
  });
});
