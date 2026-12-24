import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDirRobust } from "@/engine/background/subagents/worktree-filesystem.ts";
import { removePlugin } from "@/engine/plugins/install.ts";
import { findPluginInstallation } from "@/engine/plugins/installations.ts";
import { type LoadedPlugin, loadPluginFromDirectory } from "@/engine/plugins/loader.ts";
import { addMarketplace } from "@/engine/plugins/marketplace.ts";
import { installMarketplacePlugin } from "@/engine/plugins/marketplace-install.ts";
import { removeKnownMarketplace } from "@/engine/plugins/marketplaces-store.ts";
import * as pluginRegistry from "@/engine/plugins/registry.ts";
import { getSnapshot } from "@/engine/plugins/state.ts";
import { type OAuthFlowOptions, setMcpOAuthFlowStarterForTests } from "@/kernel/mcp/oauth/flow.ts";
import { patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import { McpActions } from "@/ui/panels/plugins/mcp-actions.ts";
import { PanelActions, type PanelHost } from "@/ui/panels/plugins/panel-actions.ts";
import {
  initialPanelState,
  type PanelState,
  withData,
  withDiscover,
  withMarketplaces,
} from "@/ui/panels/plugins/panel-state.ts";
import { installedDetailActions, pluginHomepage } from "@/ui/panels/plugins/plugin-detail.ts";
import { publishPanelTranscriptLine } from "@/ui/panels/transcript-feedback.ts";

let isolatedEnv: IsolatedTestEnv | undefined;

beforeEach(() => {
  isolatedEnv = isolateTestEnv({ prefix: "otherside-panel-actions-" });
});

afterEach(() => {
  isolatedEnv?.restore();
  isolatedEnv = undefined;
});

function makeHost(initial: PanelState): {
  host: PanelHost;
  current: () => PanelState;
} {
  let state = initial;
  return {
    host: {
      getState: () => state,
      setState: (next) => {
        state = next(state);
      },
      requestRender: () => {},
      isCancelled: () => false,
      close: () => {},
      setAuthAbort: () => {},
    },
    current: () => state,
  };
}

function makeActions(initial: PanelState): {
  actions: PanelActions;
  current: () => PanelState;
} {
  const { host, current } = makeHost(initial);
  const actions = new PanelActions(host, {
    refreshCatalog: async () => null,
    loadMcpConfig: async () => ({ config: { mcpServers: {} }, sources: {} }),
    loadDisabledMcp: async () => new Set<string>(),
  });
  return { actions, current };
}

async function settle(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!done() && Date.now() < deadline) await Bun.sleep(5);
  expect(done()).toBe(true);
}

function baseState(): PanelState {
  return initialPanelState({ commandResult: null, favorites: new Set() });
}

describe("marketplace add lifecycle", () => {
  it("a pending add refuses a second submission", async () => {
    const pending = withData(withMarketplaces(baseState(), { addInput: "/somewhere" }), {
      busy: "Adding marketplace to configuration…",
    });
    const { actions, current } = makeActions(pending);

    actions.run({ kind: "submit-add-marketplace" });
    await Bun.sleep(5);

    expect(current().data.busy).toBe("Adding marketplace to configuration…");
    expect(current().marketplaces.addInput).toBe("/somewhere");
  });

  it("a failed add clears busy and closes the form", async () => {
    const missing = join(tmpdir(), "plugins-panel-missing-marketplace-xyz");
    const { actions, current } = makeActions(withMarketplaces(baseState(), { addInput: missing }));

    actions.run({ kind: "submit-add-marketplace" });
    await settle(() => current().data.busy === null && current().marketplaces.addInput === null);

    expect(current().data.busy).toBeNull();
    expect(current().marketplaces.addInput).toBeNull();
    expect(current().data.result).toMatchObject({ isError: true });
    expect(current().data.result?.message).toContain("path not found");
  });
});

describe("marketplace add landing", () => {
  it("a marketplace just added opens on its own plugins instead of an acknowledgement", async () => {
    const name = "landing-probe-marketplace";
    const dir = mkdtempSync(join(tmpdir(), "plugins-add-landing-"));
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(dir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name, plugins: [{ name: "landing-probe", source: "./landing-probe" }] }),
    );
    const { actions, current } = makeActions(withMarketplaces(baseState(), { addInput: dir }));
    try {
      actions.run({ kind: "submit-add-marketplace" });
      await settle(() => current().nav.tab === "discover");

      expect(current().discover.marketplaceFilter).toBe(name);
      expect(current().data.result).toBeNull();
      expect(current().data.busy).toBeNull();
      expect(current().marketplaces.addInput).toBeNull();
    } finally {
      removeKnownMarketplace(name);
      removeScratch(dir);
    }
  });
});

describe("plugin install transcript feedback", () => {
  it("a failed install batch keeps a persistent result open without changing the transcript", async () => {
    transcriptActions.clear();
    let closed = false;
    const { host } = ((): { host: PanelHost } => {
      let state = baseState();
      return {
        host: {
          getState: () => state,
          setState: (next) => {
            state = next(state);
          },
          requestRender: () => {},
          isCancelled: () => false,
          close: () => {
            closed = true;
          },
          setAuthAbort: () => {},
        },
      };
    })();
    const actions = new PanelActions(host, {
      refreshCatalog: async () => null,
      loadMcpConfig: async () => ({ config: { mcpServers: {} }, sources: {} }),
      loadDisabledMcp: async () => new Set<string>(),
    });

    actions.run({
      kind: "install-batch",
      items: [
        {
          marketplace: "no-such-marketplace-xyz",
          entry: { name: "ghost-plugin", source: "./ghost" },
        } as never,
      ],
      scope: "user",
    });
    await settle(() => host.getState().data.result !== null);
    expect(getTranscriptEntries()).toHaveLength(0);
    expect(closed).toBe(false);
    expect(host.getState().data.result).toMatchObject({ isError: true, closesPanel: false });
    expect(host.getState().data.result?.message).toContain("no-such-marketplace-xyz");
    transcriptActions.clear();
  });

  it("an install refused from an entry's detail stays there with the reason above its options", async () => {
    transcriptActions.clear();
    const ghost = {
      marketplace: "no-such-marketplace-xyz",
      installed: false,
      entry: { name: "ghost-plugin", source: "./ghost" },
    } as never;
    const { actions, current } = makeActions(withDiscover(baseState(), { details: ghost }));

    actions.run({ kind: "install-batch", items: [ghost], scope: "user" });
    await settle(() => current().discover.installError !== null);

    expect(current().discover.installError).toStartWith("Failed to install: ");
    expect(current().discover.details).toBe(ghost);
    expect(current().data.result).toBeNull();
    expect(current().data.busy).toBeNull();
    expect(getTranscriptEntries()).toHaveLength(0);
  });

  it("publishPanelTranscriptLine anchors the result under its command", () => {
    transcriptActions.clear();
    publishPanelTranscriptLine("/plugins", "✓ Installed 1 plugin. Run /reload to activate.");
    publishPanelTranscriptLine("/plugins", "second result");
    const entries = getTranscriptEntries();
    expect(entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ["user", "/plugins"],
      ["command_output", "✓ Installed 1 plugin. Run /reload to activate."],
      ["command_output", "second result"],
    ]);
    expect(entries[1]?.settlementState).toBe("settled");
    expect(entries[1]?.isError).toBeUndefined();
    transcriptActions.clear();
  });
});

describe("MCP OAuth display redaction", () => {
  for (const kind of ["standalone", "plugin"] as const) {
    for (const failure of ["outcome", "exception"] as const) {
      it(`redacts ${kind} auth ${failure} before transcript publication`, async () => {
        const root = mkdtempSync(join(tmpdir(), "plugin-auth-redaction-"));
        const previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
        const previousHome = process.env.HOME;
        const previousPlugins = pluginRegistry.snapshot();
        const environment = {
          OTHERSIDE_TEST_PLUGIN_AUTH_URL: "https://example.invalid/expanded/mcp",
          OTHERSIDE_TEST_PLUGIN_AUTH_CLIENT: "expanded-fixture-client",
          OTHERSIDE_TEST_PLUGIN_AUTH_SCOPE: "expanded-fixture-scope",
        };
        const previousEnvironment = Object.fromEntries(
          Object.keys(environment).map((key) => [key, process.env[key]]),
        );
        Object.assign(process.env, environment);
        const rawConfig = {
          type: "http" as const,
          url: "${OTHERSIDE_TEST_PLUGIN_AUTH_URL}",
          oauthScopes: "${OTHERSIDE_TEST_PLUGIN_AUTH_SCOPE}",
          oauth: {
            clientId: "${OTHERSIDE_TEST_PLUGIN_AUTH_CLIENT}",
            scope: "${OTHERSIDE_TEST_PLUGIN_AUTH_SCOPE}",
            callbackPort: 43123,
          },
        };
        let receivedOptions: OAuthFlowOptions | undefined;
        process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
        process.env.HOME = join(root, "home");
        mkdirSync(process.env.HOME, { recursive: true });
        transcriptActions.clear();
        const serverName =
          kind === "plugin" ? "plugin:auth-fixture@fixture:remote" : "auth-fixture";
        const secrets = [
          "fixture-known-access-value",
          "fixture-known-refresh-value",
          "fixture-known-client-secret",
          "fixture-unrecorded-secret",
        ];
        const message = `OAuth rejected ${secrets[0]} ${secrets[1]} ${secrets[2]} client_secret=${secrets[3]}`;
        try {
          await patchOAuthRecord(serverName, {
            token: {
              accessToken: secrets[0]!,
              refreshToken: secrets[1]!,
              tokenType: "Bearer",
              obtainedAt: Date.now(),
            },
            client: { clientId: "fixture-client", clientSecret: secrets[2]! },
          });
          if (kind === "plugin") {
            const payload = join(root, "plugin");
            mkdirSync(join(payload, ".claude-plugin"), { recursive: true });
            writeFileSync(
              join(payload, ".claude-plugin/plugin.json"),
              JSON.stringify({
                name: "auth-fixture",
                mcpServers: { remote: rawConfig },
              }),
            );
            const plugin = loadPluginFromDirectory(payload, "auth-fixture@fixture", {
              requireManifest: true,
            });
            if (!plugin) throw new Error("Invalid auth fixture plugin");
            pluginRegistry.register(plugin);
          }
          setMcpOAuthFlowStarterForTests(async (options) => {
            receivedOptions = options;
            if (failure === "exception") throw new Error(message);
            return {
              authUrl: "https://example.invalid/oauth",
              callbackPort: 1,
              submitCallbackUrl: () => {},
              checkCallbackUrl: () => undefined,
              done: Promise.resolve({ kind: "failed", reason: message }),
            };
          });
          const { host, current } = makeHost(baseState());
          const actions = new McpActions(
            host,
            {
              refreshCatalog: async () => null,
              loadMcpConfig: async () => ({
                config: {
                  mcpServers: {
                    [serverName]: rawConfig,
                  },
                },
                sources: {},
              }),
              // This avoids connecting during standalone row inspection; the auth
              // starter itself is a fixture and opens neither browser nor socket.
              loadDisabledMcp: async () => new Set([serverName]),
            },
            () => {},
          );
          await actions.authenticateMcp(serverName);
          expect(receivedOptions).toMatchObject({
            serverName,
            baseUrl: environment.OTHERSIDE_TEST_PLUGIN_AUTH_URL,
            clientId: environment.OTHERSIDE_TEST_PLUGIN_AUTH_CLIENT,
            scope: environment.OTHERSIDE_TEST_PLUGIN_AUTH_SCOPE,
            callbackPort: 43123,
          });
          expect(rawConfig.url).toBe("${OTHERSIDE_TEST_PLUGIN_AUTH_URL}");
          expect(rawConfig.oauth.clientId).toBe("${OTHERSIDE_TEST_PLUGIN_AUTH_CLIENT}");
          expect(rawConfig.oauthScopes).toBe("${OTHERSIDE_TEST_PLUGIN_AUTH_SCOPE}");
          const published = getTranscriptEntries().filter(
            (entry) => entry.kind === "command_output",
          );
          expect(published).toHaveLength(0);
          expect(current().data.result?.isError).toBe(true);
          expect(current().data.result?.message).toContain(
            failure === "outcome" ? "auth failed" : "auth error",
          );
          for (const secret of secrets)
            expect(JSON.stringify({ published, state: current() })).not.toContain(secret);
          expect(current().data.busy).toBeNull();
        } finally {
          setMcpOAuthFlowStarterForTests(null);
          for (const [key, value] of Object.entries(previousEnvironment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          pluginRegistry.replaceSnapshot(previousPlugins);
          transcriptActions.clear();
          if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
          else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
          removeScratch(root);
        }
      });
    }
  }
});

describe("plugin detail in-panel feedback", () => {
  const PLUGIN = "uninstall-probe";
  const MARKETPLACE = "uninstall-probe-marketplace";

  async function installProbePlugin(): Promise<LoadedPlugin> {
    const marketplaceDir = mkdtempSync(join(tmpdir(), "plugins-uninstall-"));
    mkdirSync(join(marketplaceDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(marketplaceDir, PLUGIN), { recursive: true });
    writeFileSync(
      join(marketplaceDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: MARKETPLACE,
        plugins: [{ name: PLUGIN, source: `./${PLUGIN}`, homepage: "https://example.com/probe" }],
      }),
    );
    writeFileSync(
      join(marketplaceDir, PLUGIN, "plugin.json"),
      JSON.stringify({ name: PLUGIN, version: "1.0.0" }),
    );
    const added = await addMarketplace(marketplaceDir);
    if (!added.ok) throw new Error(`probe marketplace not added: ${added.error}`);
    const installed = await installMarketplacePlugin(MARKETPLACE, PLUGIN, "user");
    if (!installed.success) throw new Error(`probe plugin not installed: ${installed.message}`);
    const identity = `${PLUGIN}@${MARKETPLACE}`;
    const installation = findPluginInstallation(identity);
    const plugin = installation
      ? loadPluginFromDirectory(installation.installPath, identity)
      : null;
    if (!plugin) throw new Error("probe plugin did not load");
    return plugin;
  }

  it("reports a finished uninstall inside the panel and leaves the transcript alone", async () => {
    transcriptActions.clear();
    const plugin = await installProbePlugin();
    const { actions, current } = makeActions(baseState());

    actions.run({ kind: "run-detail-action", plugin, actionId: "uninstall" });
    await settle(() => current().data.commandResult !== null);

    expect(current().data.commandResult).toBe(
      `Uninstalled ${PLUGIN}. Applies when you close this menu.`,
    );
    expect(current().installed.detail.kind).toBe("list");
    expect(current().data.uninstalled.has(`${PLUGIN}@${MARKETPLACE}`)).toBe(true);
    expect(current().data.busy).toBeNull();
    expect(getTranscriptEntries()).toHaveLength(0);
    removeKnownMarketplace(MARKETPLACE);
  });

  it("offers the homepage its marketplace entry records when the plugin names none", async () => {
    const plugin = await installProbePlugin();
    try {
      expect(plugin.manifest.homepage).toBeUndefined();
      expect(pluginHomepage(plugin)).toBe("https://example.com/probe");
      expect(installedDetailActions(plugin, new Set()).map((action) => action.label)).toContain(
        "Open homepage",
      );
    } finally {
      await removePlugin(`${PLUGIN}@${MARKETPLACE}`);
      removeKnownMarketplace(MARKETPLACE);
    }
  });

  it("disabling from a plugin's view returns to the list with the change above it", async () => {
    transcriptActions.clear();
    const plugin = await installProbePlugin();
    const { actions, current } = makeActions(baseState());
    try {
      actions.run({ kind: "run-detail-action", plugin, actionId: "toggle" });
      await settle(() => current().data.commandResult !== null);

      expect(current().data.commandResult).toBe(
        `Disabled ${PLUGIN}. Applies when you close this menu.`,
      );
      expect(current().data.result).toBeNull();
      expect(current().installed.detail.kind).toBe("list");
      expect(current().data.busy).toBeNull();
      expect(getTranscriptEntries()).toHaveLength(0);
    } finally {
      removeKnownMarketplace(MARKETPLACE);
    }
  });
});

describe("marketplace update feedback", () => {
  const MISSING_SOURCE = join(tmpdir(), "definitely-missing-marketplace-dir-xyz");

  it("an update run from the roster keeps its failure on the result screen", async () => {
    transcriptActions.clear();
    const { actions, current } = makeActions(baseState());
    actions.run({ kind: "update-marketplace", source: MISSING_SOURCE, inDetail: false });
    await settle(() => current().data.result !== null);
    expect(current().data.result?.isError).toBe(true);
    expect(getTranscriptEntries()).toHaveLength(0);
  });

  it("keeps checkout progress visible while a git refresh is pending", async () => {
    const root = mkdtempSync(join(tmpdir(), "marketplace-progress-"));
    const previousRoot = process.env.OTHERSIDE_CONFIG_DIR;
    const source = join(root, "marketplace.git");
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    try {
      mkdirSync(join(source, ".claude-plugin"), { recursive: true });
      writeFileSync(
        join(source, ".claude-plugin", "marketplace.json"),
        JSON.stringify({ name: "progress-fixture", plugins: [] }),
      );
      for (const args of [
        ["init", "-q"],
        ["add", ".claude-plugin/marketplace.json"],
        ["commit", "-q", "-m", "Fixture"],
      ]) {
        execFileSync("git", args, {
          cwd: source,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Fixture",
            GIT_COMMITTER_NAME: "Fixture",
            GIT_AUTHOR_EMAIL: "fixture@example.invalid",
            GIT_COMMITTER_EMAIL: "fixture@example.invalid",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
          },
        });
      }
      expect((await addMarketplace(source)).ok).toBe(true);
      const { actions, current } = makeActions(withMarketplaces(baseState(), { view: "details" }));
      actions.run({ kind: "update-marketplace", source, inDetail: true });
      expect(current().data.busy).toContain("Refreshing marketplace cache (timeout: 120s)");
      await settle(() => current().marketplaces.detailNotice !== null);
      expect(current().marketplaces.detailNotice?.isError).toBe(false);
    } finally {
      if (previousRoot === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousRoot;
      expect(await removeDirRobust(root)).toBe(true);
    }
  });

  it("an update run from the detail screen keeps its outcome in the panel", async () => {
    transcriptActions.clear();
    const detail = withMarketplaces(baseState(), { view: "details" });
    const { actions, current } = makeActions(detail);

    actions.run({ kind: "update-marketplace", source: MISSING_SOURCE, inDetail: true });
    await settle(() => current().marketplaces.detailNotice !== null);

    expect(current().marketplaces.detailNotice?.isError).toBe(true);
    expect(current().data.busy).toBeNull();
    expect(getTranscriptEntries()).toHaveLength(0);
  });
});

describe("install feedback", () => {
  const PLUGIN = "install-probe";
  const MARKETPLACE = "install-probe-marketplace";

  it("an install that succeeds is put to use, closes the panel and names the plugin under /plugins", async () => {
    transcriptActions.clear();
    const marketplaceDir = mkdtempSync(join(tmpdir(), "plugins-install-"));
    mkdirSync(join(marketplaceDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(marketplaceDir, PLUGIN), { recursive: true });
    writeFileSync(
      join(marketplaceDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name: MARKETPLACE, plugins: [{ name: PLUGIN, source: `./${PLUGIN}` }] }),
    );
    writeFileSync(
      join(marketplaceDir, PLUGIN, "plugin.json"),
      JSON.stringify({ name: PLUGIN, version: "1.0.0" }),
    );
    const added = await addMarketplace(marketplaceDir);
    if (!added.ok) throw new Error(`probe marketplace not added: ${added.error}`);
    let closed = false;
    let state = baseState();
    const actions = new PanelActions(
      {
        getState: () => state,
        setState: (next) => {
          state = next(state);
        },
        requestRender: () => {},
        isCancelled: () => false,
        close: () => {
          closed = true;
        },
        setAuthAbort: () => {},
      },
      {
        refreshCatalog: async () => null,
        loadMcpConfig: async () => ({ config: { mcpServers: {} }, sources: {} }),
        loadDisabledMcp: async () => new Set<string>(),
      },
    );

    try {
      actions.run({
        kind: "install-batch",
        items: [
          { marketplace: MARKETPLACE, entry: { name: PLUGIN, source: `./${PLUGIN}` } } as never,
        ],
        scope: "user",
      });
      await settle(() => closed);

      expect(state.data.result).toBeNull();
      expect(getTranscriptEntries().map((entry) => [entry.kind, entry.text])).toEqual([
        ["user", "/plugins"],
        ["command_output", `✓ Installed ${PLUGIN}. Plugin is now active.`],
      ]);
      expect(
        pluginRegistry.list().some(({ pluginId }) => pluginId === `${PLUGIN}@${MARKETPLACE}`),
      ).toBe(true);
      expect(getSnapshot().needsRefresh).toBe(false);
    } finally {
      removeKnownMarketplace(MARKETPLACE);
      removeScratch(marketplaceDir);
      transcriptActions.clear();
    }
  });
});
