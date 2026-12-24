import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetOfficialCatalogForTesting } from "@/engine/plugins/marketplace.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createPluginsPanel } from "@/ui/panels/plugins/string-view.ts";

const WIDTH = 80;

describe("plugins panel Discover while the catalog loads", () => {
  let isolatedEnv: IsolatedTestEnv | undefined;
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "otherside-discover-loading-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
    _resetOfficialCatalogForTesting();
  });

  afterEach(() => {
    _resetOfficialCatalogForTesting();
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  function mountPanel(refreshCatalog: () => Promise<unknown>) {
    const panel = createPluginsPanel(() => {}, undefined, {
      refreshCatalog,
      loadMcpConfig: async () => ({ config: { mcpServers: {} }, sources: {} }),
      loadDisabledMcp: async () => new Set<string>(),
    });
    panel.mount?.({
      requestRender: () => {},
      pushFocus: () => {},
      popFocus: () => {},
      terminalRows: () => 40,
    });
    return panel;
  }

  function renderPlain(panel: ReturnType<typeof createPluginsPanel>): string[] {
    return panel.render(WIDTH).map(stripAnsi);
  }

  it("shows Loading… until the catalog read settles, then the empty roster hint", async () => {
    let settle: (value: unknown) => void = () => {};
    const panel = mountPanel(() => new Promise((resolve) => (settle = resolve)));

    const loading = renderPlain(panel);
    expect(loading.some((line) => line.includes("Loading…"))).toBe(true);
    expect(loading.some((line) => line.includes("No plugins available."))).toBe(false);

    settle(null);
    await Bun.sleep(0);
    const settled = renderPlain(panel);
    expect(settled.some((line) => line.includes("Loading…"))).toBe(false);
    expect(settled.some((line) => line.includes("No plugins available."))).toBe(true);
    expect(
      settled.some((line) => line.includes("Add a marketplace first using the Marketplaces tab.")),
    ).toBe(true);
  });

  it("stops loading when the catalog read fails", async () => {
    const panel = mountPanel(() => Promise.reject(new Error("offline")));
    await Bun.sleep(0);
    expect(renderPlain(panel).some((line) => line.includes("Loading…"))).toBe(false);
  });

  it("opening and closing the panel leaves the marketplace roster unwritten", async () => {
    const panel = mountPanel(async () => null);
    await Bun.sleep(0);
    panel.unmount?.();
    expect(existsSync(join(configDir, "plugins", "marketplaces.json"))).toBe(false);
  });
});
