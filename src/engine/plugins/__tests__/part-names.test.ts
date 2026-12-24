import { describe, expect, it } from "bun:test";
import type { PluginInstallation } from "@/engine/plugins/installations.ts";
import type { LoadedPlugin } from "@/engine/plugins/loader.ts";
import {
  type PartNameSources,
  pluginIdForPartName,
  pluginIdForServerName,
  pluginPartName,
  pluginServerName,
  registeredPartName,
  resolvePartNames,
} from "@/engine/plugins/part-names.ts";

const SESSION_DIR = "/fixture/session-plugins";

function plugin(name: string, path: string): LoadedPlugin {
  return { name, path, source: "fixture", manifest: { name } };
}

function installed(pluginId: string, installedAt: string): PluginInstallation {
  const [pluginName, marketplace] = pluginId.split("@") as [string, string];
  return {
    identity: pluginId,
    pluginId,
    installationId: `${pluginId}:user:`,
    pluginName,
    marketplace,
    scope: "user",
    version: "1.0.0",
    installPath: `/fixture/installed/${pluginId}`,
    cachePath: `/fixture/cache/${pluginId}`,
    installedAt,
    lastUpdated: installedAt,
  };
}

const acme = { pluginId: "demo@acme", plugin: plugin("demo", "/fixture/installed/demo@acme") };
const other = { pluginId: "demo@other", plugin: plugin("demo", "/fixture/installed/demo@other") };
const session = { pluginId: "demo@local", plugin: plugin("demo", `${SESSION_DIR}/demo`) };

function sources(
  entries: PartNameSources["entries"],
  installations: PluginInstallation[],
): PartNameSources {
  return { entries, installations, sessionPluginDirs: [SESSION_DIR] };
}

describe("plugin part names", () => {
  it("names an owner's parts and server by its plugin name alone", () => {
    const table = resolvePartNames(sources([acme], [installed("demo@acme", "2026-01-01")]));

    expect(pluginPartName("demo@acme", "lint", table)).toEqual({
      name: "demo:lint",
      fullName: "demo@acme:lint",
    });
    expect(pluginServerName("demo@acme", "files", table)).toBe("plugin:demo:files");
    expect(pluginIdForServerName("plugin:demo:files", table)).toBe("demo@acme");
    expect(pluginIdForPartName("demo:lint", table)).toBe("demo@acme");
  });

  it("gives the short names to the plugin installed first, whatever its id sorts as", () => {
    const table = resolvePartNames(
      sources(
        [acme, other],
        [installed("demo@other", "2026-01-01"), installed("demo@acme", "2026-02-01")],
      ),
    );

    expect(pluginPartName("demo@other", "lint", table).name).toBe("demo:lint");
    expect(pluginPartName("demo@acme", "lint", table)).toEqual({
      name: "demo@acme:lint",
      fullName: "demo@acme:lint",
      overriddenBy: { pluginId: "demo@other", plugin: "demo", marketplace: "other" },
    });
    expect(pluginServerName("demo@acme", "files", table)).toBe("plugin:demo@acme:files");
    expect(pluginIdForServerName("plugin:demo@acme:files", table)).toBe("demo@acme");
  });

  it("gives the short names to a plugin given for the run before any installed one", () => {
    const table = resolvePartNames(
      sources([acme, session], [installed("demo@acme", "2026-01-01")]),
    );

    expect(pluginPartName("demo@local", "lint", table).name).toBe("demo:lint");
    expect(pluginPartName("demo@acme", "lint", table).overriddenBy?.pluginId).toBe("demo@local");
  });

  it("keeps the names where they are when a newer plugin of the same name is installed", () => {
    const before = resolvePartNames(sources([acme], [installed("demo@acme", "2026-01-01")]));
    const after = resolvePartNames(
      sources(
        [other, acme],
        [installed("demo@acme", "2026-01-01"), installed("demo@other", "2026-03-01")],
      ),
    );

    expect(pluginPartName("demo@acme", "lint", after)).toEqual(
      pluginPartName("demo@acme", "lint", before),
    );
    expect(pluginPartName("demo@other", "lint", after).overriddenBy?.pluginId).toBe("demo@acme");
  });

  it("hands the names to the next plugin when the owner is no longer loaded", () => {
    const installations = [
      installed("demo@acme", "2026-01-01"),
      installed("demo@other", "2026-03-01"),
    ];
    const table = resolvePartNames(sources([other], installations));

    expect(pluginPartName("demo@other", "lint", table)).toEqual({
      name: "demo:lint",
      fullName: "demo@other:lint",
    });
  });

  it("breaks a tie in install time by plugin id", () => {
    const table = resolvePartNames(
      sources(
        [other, acme],
        [installed("demo@other", "2026-01-01"), installed("demo@acme", "2026-01-01")],
      ),
    );

    expect(pluginPartName("demo@acme", "lint", table).name).toBe("demo:lint");
  });

  it("reaches a part by its full name, owner or not", () => {
    const table = resolvePartNames(
      sources(
        [acme, other],
        [installed("demo@acme", "2026-01-01"), installed("demo@other", "2026-03-01")],
      ),
    );

    expect(registeredPartName("demo@acme:hello", table)).toBe("demo:hello");
    expect(registeredPartName("demo@other:hello", table)).toBe("demo@other:hello");
    expect(registeredPartName("demo:hello", table)).toBe("demo:hello");
  });
});
