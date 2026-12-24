import { describe, expect, it } from "bun:test";
import { primaryLanguage, spokenLanguageTag } from "@/kernel/std/types/voice-language.ts";
import { nearestVoiceSpeed, VOICE_SPEEDS } from "@/kernel/std/types/voice-speed.ts";

describe("spokenLanguageTag", () => {
  it("writes a tag in canonical case whatever case it was typed in", () => {
    expect(spokenLanguageTag("PT-BR")).toBe("pt-BR");
    expect(spokenLanguageTag("pt-br")).toBe("pt-BR");
    expect(spokenLanguageTag(" EN ")).toBe("en");
    expect(spokenLanguageTag("zh-hant-tw")).toBe("zh-Hant-TW");
  });

  it("is undefined for a language written as a name or anything that is not a tag", () => {
    expect(spokenLanguageTag("Portuguese")).toBeUndefined();
    expect(spokenLanguageTag("Brazilian Portuguese")).toBeUndefined();
    expect(spokenLanguageTag("pt_BR")).toBeUndefined();
    expect(spokenLanguageTag("")).toBeUndefined();
    expect(spokenLanguageTag(undefined)).toBeUndefined();
    expect(spokenLanguageTag(12)).toBeUndefined();
  });

  it("is undefined for a tag longer than sixteen characters", () => {
    expect(spokenLanguageTag("en-Latn-US")).toBe("en-Latn-US");
    expect(spokenLanguageTag("en-Latn-US-fonipa")).toBeUndefined();
  });

  it("names a tag's language without its region", () => {
    expect(primaryLanguage("pt-BR")).toBe("pt");
    expect(primaryLanguage("en")).toBe("en");
  });
});

describe("nearestVoiceSpeed", () => {
  it("keeps a speed that is allowed", () => {
    expect(nearestVoiceSpeed(1.25, VOICE_SPEEDS)).toBe(1.25);
  });

  it("moves a speed outside the allowed ones to the closest of them", () => {
    expect(nearestVoiceSpeed(2, [0.75, 1, 1.25, 1.5])).toBe(1.5);
    expect(nearestVoiceSpeed(0.5, [0.75, 1, 1.25, 1.5])).toBe(0.75);
    expect(nearestVoiceSpeed(1.2, [0.75, 1, 1.25, 1.5])).toBe(1.25);
    expect(nearestVoiceSpeed(4, VOICE_SPEEDS)).toBe(1.5);
  });

  it("takes the slower of two equally close speeds, and 1x when none is allowed", () => {
    expect(nearestVoiceSpeed(1.125, [1, 1.25])).toBe(1);
    expect(nearestVoiceSpeed(1.5, [])).toBe(1);
  });
});
