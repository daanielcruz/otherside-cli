import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { loadCorpus } from "@/engine/corpus.ts";
import {
  type DemoHome,
  installDemo,
  openDemoHome,
} from "@/engine/plugins/__tests__/demo-plugin-fixture.ts";
import * as pluginRegistry from "@/engine/plugins/registry.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { installedColumns, renderInstalledRowLines } from "@/ui/panels/plugins/installed-rows.ts";
import { buildPanelModel } from "@/ui/panels/plugins/panel-model.ts";
import { initialPanelState, withNav } from "@/ui/panels/plugins/panel-state.ts";
import { pluginDetailView } from "@/ui/panels/plugins/plugin-detail.ts";

let home: DemoHome;

beforeEach(() => {
  home = openDemoHome();
  installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
  installDemo("other", "2026-02-01T00:00:00.000Z", "other");
  loadCorpus({ cwd: home.project });
});

afterEach(() => {
  home.close();
});

function installedRowText(pluginId: string): string {
  const state = withNav(initialPanelState({ commandResult: null, favorites: new Set() }), {
    tab: "installed",
  });
  const { model } = buildPanelModel(state, { width: 120, terminalRows: 60 });
  const row = model.installedRows.find(
    (candidate) => candidate.kind === "item" && candidate.item.id === pluginId,
  );
  if (!row) throw new Error(`no installed row for ${pluginId}`);
  return stripAnsi(renderInstalledRowLines(row, false, false, installedColumns(116))[0]!);
}

function detailText(pluginId: string): string {
  const plugin = pluginRegistry.get(pluginId);
  if (!plugin) throw new Error(`${pluginId} is not loaded`);
  const view = pluginDetailView({
    plugin,
    contentWidth: 116,
    actions: [],
    actionIndex: 0,
    notice: null,
  });
  return stripAnsi(view.body.join("\n"));
}

describe("two installed plugins of one name", () => {
  it("shows the later one's row as overridden by the first", () => {
    expect(installedRowText("demo@other")).toContain("Overridden by demo from acme");
    expect(installedRowText("demo@acme")).not.toContain("Overridden");
  });

  it("lists each plugin's parts and servers by the names they answer to", () => {
    expect(detailText("demo@acme")).toContain("Commands: demo:hello");
    expect(detailText("demo@acme")).toContain("MCP Servers: plugin:demo:files, plugin:demo:remote");
    expect(detailText("demo@other")).toContain("Overridden by demo from acme");
    expect(detailText("demo@other")).toContain("Skills: demo@other:lint");
  });
});
