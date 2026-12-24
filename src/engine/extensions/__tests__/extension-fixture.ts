import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ExtensionConnection,
  type ExtensionPort,
  type ExtOperation,
} from "@/engine/extensions/index.ts";
import { activeInstallPath } from "@/engine/plugins/installation-paths.ts";
import type { McpAddCommand } from "@/kernel/mcp/server-flags.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { parseArgs } from "@/modes/args.ts";

/** The stdio fixture server that records each start in the file it is given. */
export const MARKER_SERVER = resolve(
  import.meta.dir,
  "../../../modes/acp/__tests__/mcp-marker-fixture.ts",
);

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** A scratch config root and project folder, with the config root in effect until `restore`. */
export class ExtensionScratch {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "otherside-ext-")));
  readonly config = join(this.root, "config");
  readonly project = join(this.root, "project");
  readonly marker = join(this.root, "server-started");
  private readonly isolatedEnv: IsolatedTestEnv;

  constructor() {
    mkdirSync(this.config, { recursive: true });
    mkdirSync(this.project, { recursive: true });
    this.isolatedEnv = isolateTestEnv({
      root: this.root,
      homeDir: join(this.root, "home"),
      configDir: this.config,
      remoteHomeDir: this.config,
    });
  }

  /** A local server definition whose start the marker file records. */
  markerServer(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: "stdio",
      command: process.execPath,
      args: [MARKER_SERVER, this.marker],
      ...extra,
    };
  }

  /** The processes the marker server recorded starting. */
  starts(): number[] {
    if (!existsSync(this.marker)) return [];
    return readFileSync(this.marker, "utf8").trim().split("\n").filter(Boolean).map(Number);
  }

  restore(): void {
    this.isolatedEnv.restore();
    removeScratch(this.root);
  }
}

/** A user-scope plugin installation that brings one server. */
export function installPluginWithServer(
  scratch: ExtensionScratch,
  server: Record<string, unknown>,
): void {
  installPluginsWithServers(scratch, [{ marketplace: "official", server }]);
}

/**
 * User-scope installations of plugins all named "formatter", each from its own marketplace and
 * bringing one server; the first is installed first and so owns the name.
 */
export function installPluginsWithServers(
  scratch: ExtensionScratch,
  plugins: Array<{ marketplace: string; server: Record<string, unknown> }>,
): void {
  const installations = plugins.map(({ marketplace, server }, index) => {
    const installPath = activeInstallPath("formatter", "user", marketplace, "1.0.0");
    writeJson(join(installPath, "plugin.json"), { name: "formatter", version: "1.0.0" });
    writeJson(join(installPath, ".mcp.json"), { mcpServers: { lint: server } });
    const installedAt = `2026-01-0${index + 1}T00:00:00.000Z`;
    const identity = `formatter@${marketplace}`;
    return [
      identity,
      [
        {
          identity,
          pluginName: "formatter",
          marketplace,
          scope: "user",
          version: "1.0.0",
          installPath,
          installedAt,
          lastUpdated: installedAt,
        },
      ],
    ];
  });
  writeJson(join(scratch.config, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: Object.fromEntries(installations),
  });
}

/** Reads a pasted `mcp add` command as the command line does. */
function parseMcpCommand(words: string[]): McpAddCommand {
  const mode = parseArgs(["bun", "otherside", ...words]);
  if (mode.kind === "mcp") return mode.command;
  throw new Error(mode.kind === "error" ? mode.message : "Paste a command that adds a server.");
}

/** Keeps every notification a connection sends, in order. */
export class RecordingPort implements ExtensionPort {
  readonly operations: ExtOperation[] = [];
  readonly changes: Array<{ area: string; directory: string | undefined }> = [];
  readonly parseMcpCommand = parseMcpCommand;

  operationChanged(operation: ExtOperation): void {
    this.operations.push(operation);
  }

  areaChanged(area: string, directory: string | undefined): void {
    this.changes.push({ area, directory });
  }

  /** The final state of the operation, once it has one. */
  async finished(id: string): Promise<ExtOperation> {
    for (let attempt = 0; attempt < 400; attempt++) {
      const final = this.operations.findLast(
        (operation) => operation.id === id && operation.status !== "running",
      );
      if (final) return final;
      await Bun.sleep(10);
    }
    throw new Error(`Operation ${id} did not finish`);
  }
}

const openConnections: ExtensionConnection[] = [];

export function testConnection(now?: () => number): {
  connection: ExtensionConnection;
  port: RecordingPort;
} {
  const port = new RecordingPort();
  const connection = new ExtensionConnection(port, now);
  openConnections.push(connection);
  return { connection, port };
}

/** Closes every connection a test opened, with its watch and its operations. */
export async function closeTestConnections(): Promise<void> {
  for (const connection of openConnections.splice(0)) await connection.close();
}
