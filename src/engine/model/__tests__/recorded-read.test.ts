import { describe, expect, it } from "bun:test";
import { requiresRecordedRead } from "@/engine/model/facts/recorded-read.ts";

describe("requiresRecordedRead", () => {
  it("lets a current Claude release on the Anthropic route go without a recorded Read", () => {
    expect(requiresRecordedRead("anthropic", "claude-opus-5-5")).toBe(false);
    expect(requiresRecordedRead("anthropic", "claude-sonnet-5-5[1m]")).toBe(false);
    expect(requiresRecordedRead("anthropic", "claude-opus-4-8")).toBe(false);
  });

  it("keeps the requirement for every Claude release in the strict roster", () => {
    expect(requiresRecordedRead("anthropic", "claude-opus-4-6")).toBe(true);
    expect(requiresRecordedRead("anthropic", "claude-opus-4-6[1m]")).toBe(true);
    expect(requiresRecordedRead("anthropic", "claude-haiku-4-5-20251001")).toBe(true);
    expect(requiresRecordedRead("anthropic", "claude-3-5-sonnet-20241022")).toBe(true);
  });

  it("reads an unversioned first release as its .0 entry in the roster", () => {
    expect(requiresRecordedRead("anthropic", "claude-opus-4-20250514")).toBe(true);
    expect(requiresRecordedRead("anthropic", "claude-sonnet-4")).toBe(true);
  });

  it("keeps the requirement for a Claude id served by a non-Anthropic route", () => {
    expect(requiresRecordedRead("antigravity", "claude-opus-5-5")).toBe(true);
  });

  it("keeps the requirement for every non-Claude model", () => {
    expect(requiresRecordedRead("codex", "gpt-5.5")).toBe(true);
    expect(requiresRecordedRead("antigravity", "gemini-3-pro")).toBe(true);
    expect(requiresRecordedRead("deepseek", "deepseek-v4")).toBe(true);
    expect(requiresRecordedRead("anthropic", "not-a-claude-model")).toBe(true);
  });

  it("keeps the requirement when the route is unknown", () => {
    expect(requiresRecordedRead(undefined, undefined)).toBe(true);
    expect(requiresRecordedRead("anthropic", undefined)).toBe(true);
  });
});
