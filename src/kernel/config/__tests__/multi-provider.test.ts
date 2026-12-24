import { describe, expect, it } from "bun:test";
import { normalizeConfig } from "@/kernel/config/config.ts";
import { descriptorFor } from "@/kernel/config/registry.ts";

describe("Multi-provider setting", () => {
  it("is off unless stored on", () => {
    expect(normalizeConfig({}).multiProvider).toBeUndefined();
    expect(normalizeConfig({ multiProvider: true }).multiProvider).toBe(true);
    expect(normalizeConfig({ multiProvider: false }).multiProvider).toBe(false);
  });

  it.each([
    ["default", true],
    ["disabled", undefined],
    ["feudalism", undefined],
    ["soft", undefined],
  ] as const)("reads an earlier build's %s routing mode as %p", (mode, multiProvider) => {
    const cfg = normalizeConfig({ orchestrationMode: mode });
    expect(cfg.multiProvider).toBe(multiProvider);
    expect(cfg).not.toHaveProperty("orchestrationMode");
  });

  it("prefers the stored setting over an earlier routing mode", () => {
    expect(
      normalizeConfig({ multiProvider: false, orchestrationMode: "default" }).multiProvider,
    ).toBe(false);
  });

  it("registers only the boolean field", () => {
    expect(descriptorFor("multiProvider")?.validate?.(true)).toBe(true);
    expect(descriptorFor("multiProvider")?.validate?.("default")).toBeUndefined();
    expect(descriptorFor("orchestrationMode" as never)).toBeUndefined();
    expect(descriptorFor("tierSelectorEnabled" as never)).toBeUndefined();
    expect(descriptorFor("orchestratorMode" as never)).toBeUndefined();
  });
});
