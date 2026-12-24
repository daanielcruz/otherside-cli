import { describe, expect, it } from "bun:test";
import { ANTHROPIC_SPOKEN_LANGUAGES } from "@/engine/providers/anthropic/conversation/spoken-languages.ts";
import { ANTHROPIC_VOICES } from "@/engine/providers/anthropic/conversation/voices.ts";
import { callVoice, voicesSpeaking } from "@/engine/voice/call-voice.ts";
import listed from "./fixtures/spoken-languages.json" with { type: "json" };

function wireKeys(language: string): string[] {
  return voicesSpeaking(ANTHROPIC_VOICES, language).map((voice) => voice.voice);
}

describe("Anthropic spoken languages", () => {
  it("are the service's list: every language, in its order, with its names and voices", () => {
    expect(ANTHROPIC_SPOKEN_LANGUAGES).toHaveLength(57);
    expect(ANTHROPIC_SPOKEN_LANGUAGES).toEqual(
      listed.map(({ code, name, voices }) => ({
        code,
        name,
        voices: voices.map(({ id, name: voiceName }) => ({ id, name: voiceName })),
      })),
    );
  });

  it("offer each voice under its language with the service's language name", () => {
    expect(ANTHROPIC_VOICES).toContainEqual({
      language: "zh-CN",
      languageLabel: "Chinese (Mandarin)",
      style: "rouhe",
      label: "柔和",
      voice: "zh-CN-rouhe",
    });
    expect(ANTHROPIC_VOICES).toContainEqual({
      language: "arz",
      languageLabel: "Egyptian Arabic",
      style: "b",
      label: "صافي",
      voice: "arz-b",
    });
  });

  it("give every voice a style unique within its language", () => {
    for (const { code, voices } of ANTHROPIC_SPOKEN_LANGUAGES) {
      const styles = voicesSpeaking(ANTHROPIC_VOICES, code).map((voice) => voice.style);
      expect(new Set(styles).size).toBe(voices.length);
    }
  });

  it("keep the Brazilian Portuguese styles stored before every language was listed", () => {
    expect(
      callVoice(ANTHROPIC_VOICES, { voiceLanguage: "pt-BR", voiceStyle: "suave" })?.voice,
    ).toBe("pt-BR-suave");
    expect(callVoice(ANTHROPIC_VOICES, { language: "PT-BR", voiceStyle: "clara" })?.voice).toBe(
      "pt-BR-clara",
    );
  });

  it("offer English and its regions the same five voices, mellow among them", () => {
    const english = ["buttery", "airy", "mellow", "glassy", "rounded"];
    expect(wireKeys("en")).toEqual(english);
    expect(wireKeys("en-GB")).toEqual(english);
    expect(wireKeys("en-IN")).toEqual(english);
    expect(wireKeys("en-US")).toEqual(english);
  });

  it("speak plain Portuguese with the Brazilian voices, and each region with only its own", () => {
    expect(wireKeys("pt")).toEqual(["pt-BR-clara", "pt-BR-suave"]);
    expect(wireKeys("pt-BR")).toEqual(["pt-BR-clara", "pt-BR-suave"]);
    expect(wireKeys("pt-PT")).toEqual(["pt-PT-clara", "pt-PT-suave"]);
  });

  it("speak a region the service does not list with the language without its region, else with none", () => {
    expect(wireKeys("es-MX")).toEqual(["es-suave", "es-clara"]);
    expect(wireKeys("zh-TW")).toEqual([]);
    expect(wireKeys("zu")).toEqual([]);
  });

  it("speak plain Chinese with the Mandarin voices, the only Chinese the service lists", () => {
    expect(wireKeys("zh")).toEqual(wireKeys("zh-CN"));
    expect(wireKeys("zh")).toContain("zh-CN-rouhe");
  });

  it("send no voice for a stored style of another language", () => {
    expect(
      callVoice(ANTHROPIC_VOICES, { voiceLanguage: "fr", voiceStyle: "buttery" }),
    ).toBeUndefined();
    expect(
      callVoice(ANTHROPIC_VOICES, { voiceLanguage: "en", voiceStyle: "douce" }),
    ).toBeUndefined();
    expect(callVoice(ANTHROPIC_VOICES, { voiceLanguage: "fr", voiceStyle: "douce" })?.voice).toBe(
      "fr-douce",
    );
  });
});
