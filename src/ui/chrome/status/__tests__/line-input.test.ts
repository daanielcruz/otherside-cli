import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  buildStatuslineInput,
  nextMultiProviderNotice,
  renderNativeStatusline,
  resetMultiProviderNoticeState,
} from "../line-input.ts";

registerAllProviders();

describe("statusline context usage", () => {
  test("counts assistant output against the next context window", () => {
    const input = buildStatuslineInput({
      state: {
        provider: "xai",
        model: "grok-4.6",
        permissionMode: "default",
      } as never,
      sessionId: "s1",
      version: "test",
      cwd: "/repo",
      inputTokens: 447_000,
      outputTokens: 84_603,
    });

    expect(input.context_window.context_window_size).toBe(500_000);
    expect(input.context_window.used_percentage).toBe(100);
    expect(renderNativeStatusline(input)).toContain("0K available");
  });
});

describe("statusline output style", () => {
  const baseArgs = {
    state: { provider: "xai", model: "grok-4.6", permissionMode: "default" } as never,
    sessionId: "s1",
    version: "test",
    cwd: "/repo",
  };

  test("reports the default style when none is configured", () => {
    expect(buildStatuslineInput(baseArgs).output_style).toEqual({ name: "default" });
  });

  test("reports the configured style by name", () => {
    expect(buildStatuslineInput({ ...baseArgs, outputStyle: "Proactive" }).output_style).toEqual({
      name: "Proactive",
    });
  });
});

describe("Multi-provider notice dedup", () => {
  beforeEach(() => {
    resetMultiProviderNoticeState();
  });

  afterEach(() => {
    resetMultiProviderNoticeState();
  });

  test("fires the startup notice once and never for repeated observations", () => {
    expect(nextMultiProviderNotice(true)).toBe("Multi-provider is on");
    expect(nextMultiProviderNotice(true)).toBeNull();
    expect(nextMultiProviderNotice(true)).toBeNull();
  });

  test("stays silent at startup while Multi-provider is off", () => {
    expect(nextMultiProviderNotice(false)).toBeNull();
    expect(nextMultiProviderNotice(false)).toBeNull();
  });

  test("fires exactly once per switch, including switching off", () => {
    expect(nextMultiProviderNotice(true)).not.toBeNull();
    expect(nextMultiProviderNotice(true)).toBeNull();
    expect(nextMultiProviderNotice(false)).toBe("Multi-provider turned off");
    expect(nextMultiProviderNotice(false)).toBeNull();
  });

  test("announces turning on after an off startup as a switch", () => {
    expect(nextMultiProviderNotice(false)).toBeNull();
    expect(nextMultiProviderNotice(true)).toBe("Multi-provider turned on");
  });
});
