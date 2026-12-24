import { describe, expect, it } from "bun:test";
import { CODEX_SPOKEN_VOICES } from "@/engine/providers/codex/conversation/voices.ts";
import { callOpeningLanguage, voicesSpeaking } from "@/engine/voice/call-voice.ts";

function languagesSpeaking(language: string): string[] {
  return [...new Set(voicesSpeaking(CODEX_SPOKEN_VOICES, language).map((voice) => voice.language))];
}

describe("Codex spoken voices", () => {
  it("speak plain English with the American voices", () => {
    expect(languagesSpeaking("en")).toEqual(["en-US"]);
  });

  it("speak plain Portuguese with the Brazilian voices", () => {
    expect(languagesSpeaking("pt")).toEqual(["pt-BR"]);
  });

  it("speak plain Spanish with the Argentinian voices", () => {
    expect(languagesSpeaking("es")).toEqual(["es-AR"]);
  });

  it("speak each listed region with only its own voices", () => {
    expect(languagesSpeaking("en-GB")).toEqual(["en-GB"]);
    expect(languagesSpeaking("es-MX")).toEqual(["es-MX"]);
  });

  it("open a call in plain Spanish in the region whose voices speak it", () => {
    expect(callOpeningLanguage(CODEX_SPOKEN_VOICES, { voiceLanguage: "es" })).toBe("es-AR");
  });
});
