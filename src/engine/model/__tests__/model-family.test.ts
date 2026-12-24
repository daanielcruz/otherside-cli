import { describe, expect, it } from "bun:test";
import {
  modelAcceptsSystemTurns,
  modelIsToldOfSystemTurns,
  modelKeepsThinkingOn,
  modelSupportsMidConversationSystem,
} from "@/engine/model/facts/model-family.ts";

describe("modelKeepsThinkingOn", () => {
  it("names the models whose thinking cannot be turned off", () => {
    for (const base of [
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
      "claude-mythos-5-2",
      "glm-5.3",
      "glm-5.3-flash",
      "GLM-5.3",
      "GLM-5.3-flash",
    ]) {
      expect(modelKeepsThinkingOn(base)).toBe(true);
    }
    for (const base of [
      "claude-opus-5",
      "claude-sonnet-5",
      "claude-haiku-4-5",
      "kimi-for-coding",
      "glm-5.2",
      "glm-5-turbo",
    ]) {
      expect(modelKeepsThinkingOn(base)).toBe(false);
    }
  });
});

describe("modelAcceptsSystemTurns", () => {
  const GRANTED = [
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-fable-5-2",
    "claude-sonnet-5",
    "claude-opus-4-5",
    "claude-sonnet-4-5",
    "claude-sonnet-4-6",
    "claude-haiku-5-5",
  ];

  for (const base of GRANTED) {
    it(`accepts them on ${base}`, () => {
      expect(modelAcceptsSystemTurns(base)).toBe(true);
    });
  }

  it("refuses them on Opus before 4.8", () => {
    expect(modelAcceptsSystemTurns("claude-opus-4-6")).toBe(false);
    expect(modelAcceptsSystemTurns("claude-opus-4-7")).toBe(false);
    expect(modelAcceptsSystemTurns("claude-opus-4-8")).toBe(true);
  });

  it("refuses them on claude-haiku-4-5", () => {
    expect(modelAcceptsSystemTurns("claude-haiku-4-5")).toBe(false);
  });
});

// Outside the unwrap set a model promotes keeping the reminder wrapper.
describe("modelSupportsMidConversationSystem", () => {
  const SUPPORTED = [
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-fable-5-2",
    "claude-mythos-5-2",
    "claude-haiku-5-5",
    "claude-sonnet-5-5",
  ];
  const UNSUPPORTED = [
    "claude-sonnet-5",
    "claude-opus-4-5",
    "claude-sonnet-4-5",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-3-5-sonnet-20241022",
  ];

  for (const base of SUPPORTED) {
    it(`assembles mid-system for ${base}`, () => {
      expect(modelSupportsMidConversationSystem(base)).toBe(true);
    });
  }

  for (const base of UNSUPPORTED) {
    it(`withholds mid-system blocks from ${base}`, () => {
      expect(modelSupportsMidConversationSystem(base)).toBe(false);
    });
  }
});

describe("modelIsToldOfSystemTurns", () => {
  it("tells the models that take unwrapped system turns about them", () => {
    for (const base of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"]) {
      expect(modelIsToldOfSystemTurns(base)).toBe(true);
    }
  });

  it("tells Opus 4.8 about the reminder tags although it takes unwrapped system turns", () => {
    expect(modelSupportsMidConversationSystem("claude-opus-4-8")).toBe(true);
    expect(modelIsToldOfSystemTurns("claude-opus-4-8")).toBe(false);
  });

  it("tells the models outside the unwrap set about the reminder tags", () => {
    expect(modelIsToldOfSystemTurns("claude-sonnet-5")).toBe(false);
    expect(modelIsToldOfSystemTurns("claude-opus-4-6")).toBe(false);
  });
});
