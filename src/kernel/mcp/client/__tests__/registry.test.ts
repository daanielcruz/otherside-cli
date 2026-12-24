import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  type SteppedClock,
  steppedClock,
  until,
} from "@/kernel/mcp/__tests__/stepped-clock.fixture.ts";
import type {
  McpClient,
  McpConnectionHooks,
  McpResourceInfo,
  McpServerCapabilities,
  McpServerConfig,
  McpToolInfo,
} from "@/kernel/mcp/protocol/types.ts";
import { UnauthorizedError } from "@/kernel/mcp/protocol/types.ts";
import { setReconnectClockForTests } from "@/kernel/mcp/runtime/reconnect.ts";
import {
  clientFor,
  clientForNamespace,
  closeAllClients,
  connectingSpell,
  dropClient,
  hasPendingMcpServers,
  inspectServer,
  isSessionClientRedialing,
  keepOnlyClients,
  mcpServerStatuses,
  openSessionClient,
  serverConnectionFailure,
  sessionServerStatuses,
  setMcpClientSpawnerForTests,
  watchSessionConnections,
} from "../registry.ts";

class FakeMcpClient implements McpClient {
  private closed = false;

  async listTools(): Promise<McpToolInfo[]> {
    return [];
  }

  async callTool(): Promise<unknown> {
    return null;
  }

  async listResources(): Promise<McpResourceInfo[]> {
    return [];
  }

  async readResource(): Promise<unknown> {
    return null;
  }

  async listDirectory() {
    return { resources: [] };
  }

  serverCapabilities(): McpServerCapabilities | null {
    return null;
  }

  serverInstructions(): string | null {
    return null;
  }

  async listPrompts() {
    return [];
  }

  async getPrompt() {
    return { messages: [] };
  }

  announce(): void {}

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
  }
}

/** Tells whoever opened it when it ends, the way a transport does. */
class ObservedMcpClient extends FakeMcpClient {
  constructor(private readonly hooks: McpConnectionHooks) {
    super();
  }

  override close(): void {
    if (this.isClosed()) return;
    super.close();
    this.hooks.onClosed();
  }
}

function missingSpawnResolver(): never {
  throw new Error("spawn resolver was not set");
}

const config: McpServerConfig = { type: "stdio", command: "mcp-server", args: ["--demo"] };

describe("MCP client registry", () => {
  afterEach(async () => {
    await closeAllClients();
    setMcpClientSpawnerForTests(null);
  });

  it("does not fetch tools from a server without tool capability", async () => {
    const client = new FakeMcpClient();
    const tools = spyOn(client, "listTools");
    setMcpClientSpawnerForTests(async () => client);
    expect((await inspectServer("fixture", config)).status).toBe("connected");
    expect(tools).not.toHaveBeenCalled();
  });

  it("bounds the tools health request and keeps a connected failure distinct", async () => {
    const client = new FakeMcpClient();
    client.serverCapabilities = () => ({ tools: {} });
    client.listTools = () => new Promise<McpToolInfo[]>(() => {});
    setMcpClientSpawnerForTests(async () => client);
    expect(await inspectServer("fixture", config, { toolsTimeoutMs: 5 })).toMatchObject({
      status: "connected",
      toolsError: true,
      error: "MCP tools/list health check timed out",
    });
  });

  it("reports tools/list authentication challenges as needs-auth", async () => {
    const client = new FakeMcpClient();
    client.serverCapabilities = () => ({ tools: {} });
    client.listTools = async () => {
      throw new UnauthorizedError({
        message: "fixture authentication challenge",
        challenge: { resourceMetadataUrl: null, scope: null },
      });
    };
    setMcpClientSpawnerForTests(async () => client);
    expect((await inspectServer("fixture", config)).status).toBe("needs-auth");
  });

  it("keeps the challenge behind a needs-auth status for the sign-in it prompts", async () => {
    const challenge = {
      resourceMetadataUrl: "https://resource.example/.well-known/oauth-protected-resource",
      scope: "files:read",
    };
    setMcpClientSpawnerForTests(async () => {
      throw new UnauthorizedError({ message: "fixture authentication challenge", challenge });
    });
    expect(await inspectServer("fixture", config)).toMatchObject({
      status: "needs-auth",
      authChallenge: challenge,
    });
  });

  it("reports pending session servers until their connection settles", async () => {
    let resolveSpawn: (client: McpClient) => void = missingSpawnResolver;
    setMcpClientSpawnerForTests(
      () =>
        new Promise<McpClient>((resolve) => {
          resolveSpawn = resolve;
        }),
    );

    expect(hasPendingMcpServers()).toBe(false);
    const connection = clientFor("playwright", config);
    expect(hasPendingMcpServers()).toBe(true);

    resolveSpawn(new FakeMcpClient());
    await connection;
    expect(hasPendingMcpServers()).toBe(false);
  });

  it("deduplicates concurrent spawns for the same server key", async () => {
    let spawnCount = 0;
    let resolveSpawn: (client: McpClient) => void = missingSpawnResolver;
    setMcpClientSpawnerForTests(
      () =>
        new Promise<McpClient>((resolve) => {
          spawnCount += 1;
          resolveSpawn = resolve;
        }),
    );

    const first = clientFor("playwright", config);
    const second = clientFor("playwright", config);
    await Promise.resolve();

    expect(spawnCount).toBe(1);
    const client = new FakeMcpClient();
    resolveSpawn(client);

    expect(await first).toBe(client);
    expect(await second).toBe(client);
    expect(await clientFor("playwright", config)).toBe(client);
    expect(spawnCount).toBe(1);
  });

  it("does not share clients for configs with different environment", async () => {
    let spawnCount = 0;
    setMcpClientSpawnerForTests(async () => {
      spawnCount += 1;
      return new FakeMcpClient();
    });

    const first = await clientFor("playwright", config);
    const second = await clientFor("playwright", {
      ...config,
      env: { PROFILE: "isolated" },
    });

    expect(second).not.toBe(first);
    expect(spawnCount).toBe(2);
  });

  it("spawns a replacement after a cached client closes", async () => {
    let spawnCount = 0;
    setMcpClientSpawnerForTests(async () => {
      spawnCount += 1;
      return new FakeMcpClient();
    });

    const first = await clientFor("playwright", config);
    first.close();
    const second = await clientFor("playwright", config);

    expect(second).not.toBe(first);
    expect(spawnCount).toBe(2);
  });

  it("does not cache a client that resolves after closeAllClients", async () => {
    let spawnCount = 0;
    let resolveFirst: (client: McpClient) => void = missingSpawnResolver;
    setMcpClientSpawnerForTests(async () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return new Promise<McpClient>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new FakeMcpClient();
    });

    const firstPromise = clientFor("playwright", config);
    await Promise.resolve();
    const closePromise = closeAllClients();
    const first = new FakeMcpClient();
    resolveFirst(first);

    await closePromise;
    expect(await firstPromise).toBe(first);
    expect(first.isClosed()).toBe(true);
    const second = await clientFor("playwright", config);

    expect(second).not.toBe(first);
    expect(second.isClosed()).toBe(false);
    expect(spawnCount).toBe(2);
  });

  it("does not cache a client that resolves after dropClient", async () => {
    let spawnCount = 0;
    let resolveFirst: (client: McpClient) => void = missingSpawnResolver;
    setMcpClientSpawnerForTests(async () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return new Promise<McpClient>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new FakeMcpClient();
    });

    const firstPromise = clientFor("playwright", config);
    await Promise.resolve();
    const dropPromise = dropClient("playwright", config);
    const first = new FakeMcpClient();
    resolveFirst(first);

    await dropPromise;
    expect(await firstPromise).toBe(first);
    expect(first.isClosed()).toBe(true);
    const second = await clientFor("playwright", config);

    expect(second).not.toBe(first);
    expect(spawnCount).toBe(2);
  });

  it("keeps a plugin MCP name in the session lifecycle despite its namespace separators", async () => {
    setMcpClientSpawnerForTests(async () => new FakeMcpClient());
    const pluginName = "plugin:demo@market:playwright";

    const client = await clientFor(pluginName, config);

    expect(mcpServerStatuses([pluginName])).toEqual([{ name: pluginName, status: "connected" }]);
    await keepOnlyClients([]);
    expect(client.isClosed()).toBe(true);
    expect(hasPendingMcpServers()).toBe(false);
    expect(mcpServerStatuses([pluginName])).toEqual([{ name: pluginName, status: "pending" }]);
  });

  it("keeps only active clients and closes others when keepOnlyClients is called", async () => {
    let spawnCount = 0;
    setMcpClientSpawnerForTests(async () => {
      spawnCount += 1;
      return new FakeMcpClient();
    });

    const first = await clientFor("playwright", config);
    const second = await clientFor("gcal", { type: "http", url: "https://gcal" });

    expect(spawnCount).toBe(2);
    expect(first.isClosed()).toBe(false);
    expect(second.isClosed()).toBe(false);

    await keepOnlyClients([{ name: "playwright", config }]);

    expect(first.isClosed()).toBe(false);
    expect(second.isClosed()).toBe(true);

    const third = await clientFor("gcal", { type: "http", url: "https://gcal" });
    expect(third).not.toBe(second);
    expect(spawnCount).toBe(3);
  });
});

describe("session connection changes", () => {
  let changes = 0;
  let stopWatching: () => void = () => {};

  function watchChanges(): void {
    changes = 0;
    stopWatching = watchSessionConnections(() => {
      changes += 1;
    });
  }

  afterEach(async () => {
    stopWatching();
    await closeAllClients();
    setMcpClientSpawnerForTests(null);
  });

  it("announces a connection that opens and one that is refused", async () => {
    let refuse = false;
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => {
      if (refuse) throw new Error("fixture refused the connection");
      return new ObservedMcpClient(hooks);
    });
    watchChanges();

    await clientFor("lantern", config);
    expect(changes).toBe(1);

    refuse = true;
    await expect(clientFor("beacon", config)).rejects.toThrow("fixture refused the connection");
    expect(changes).toBe(2);
    expect(mcpServerStatuses(["beacon"])).toEqual([{ name: "beacon", status: "failed" }]);
    expect(serverConnectionFailure("beacon")).toEqual({
      message: "fixture refused the connection",
    });
  });

  it("releases and announces a connection that ends on its own", async () => {
    let spawnCount = 0;
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => {
      spawnCount += 1;
      return new ObservedMcpClient(hooks);
    });
    const first = await clientFor("lantern", config);
    watchChanges();

    first.close();

    expect(changes).toBe(1);
    expect(openSessionClient("lantern", config)).toBeNull();
    expect(mcpServerStatuses(["lantern"])).toEqual([{ name: "lantern", status: "failed" }]);
    const second = await clientFor("lantern", config);
    expect(second).not.toBe(first);
    expect(spawnCount).toBe(2);
  });

  it("announces a dropped connection once, not again when it closes", async () => {
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => new ObservedMcpClient(hooks));
    await clientFor("lantern", config);
    watchChanges();

    await dropClient("lantern", config);

    expect(changes).toBe(1);
  });

  it("announces servers that leave the configuration", async () => {
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => new ObservedMcpClient(hooks));
    await clientFor("lantern", config);
    watchChanges();

    await keepOnlyClients([{ name: "lantern", config }]);
    expect(changes).toBe(0);

    await keepOnlyClients([]);
    expect(changes).toBe(1);
  });

  it("keeps connections opened for an agent out of the session's changes", async () => {
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => new ObservedMcpClient(hooks));
    watchChanges();

    const client = await clientForNamespace("fork:fixture", "lantern", config);
    client.close();

    expect(changes).toBe(0);
  });

  it("lists every session server by name with where it stands, leaving agent connections out", async () => {
    let resolveZeta: (client: McpClient) => void = missingSpawnResolver;
    setMcpClientSpawnerForTests(async (name, _config, hooks) => {
      if (name === "beacon") throw new Error("fixture refused the connection");
      if (name === "zeta") {
        return new Promise<McpClient>((resolve) => {
          resolveZeta = resolve;
        });
      }
      return new ObservedMcpClient(hooks);
    });

    const zeta = clientFor("zeta", config);
    await clientFor("lantern", config);
    await expect(clientFor("beacon", config)).rejects.toThrow("fixture refused the connection");
    await clientForNamespace("fork:fixture", "alpha", config);

    expect(sessionServerStatuses()).toEqual([
      { name: "beacon", status: "failed" },
      { name: "lantern", status: "connected" },
      { name: "zeta", status: "pending" },
    ]);

    resolveZeta(new FakeMcpClient());
    await zeta;
    expect(sessionServerStatuses().map((entry) => entry.status)).toEqual([
      "failed",
      "connected",
      "connected",
    ]);
  });

  it("reading the session servers changes nothing it reads", async () => {
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => new ObservedMcpClient(hooks));
    await clientFor("lantern", config);
    watchChanges();

    const first = sessionServerStatuses();
    expect(sessionServerStatuses()).toEqual(first);
    expect(changes).toBe(0);
    expect(openSessionClient("lantern", config)?.isClosed()).toBe(false);
  });

  it("reads an open connection without ever opening one", async () => {
    let spawnCount = 0;
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => {
      spawnCount += 1;
      return new ObservedMcpClient(hooks);
    });

    expect(openSessionClient("lantern", config)).toBeNull();
    expect(spawnCount).toBe(0);

    const client = await clientFor("lantern", config);
    expect(openSessionClient("lantern", config)).toBe(client);
    expect(spawnCount).toBe(1);
  });
});

describe("dialing a connection again", () => {
  let clock: SteppedClock;

  beforeEach(() => {
    clock = steppedClock();
    setReconnectClockForTests(clock.clock);
  });

  afterEach(async () => {
    await closeAllClients();
    setMcpClientSpawnerForTests(null);
    setReconnectClockForTests(null);
  });

  /** A spawner that fails while `refusing` holds, counting every attempt. */
  function flakySpawner(failure: () => Error) {
    const state = { refusing: false, attempts: 0, opened: [] as ObservedMcpClient[] };
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => {
      state.attempts += 1;
      if (state.refusing) throw failure();
      const client = new ObservedMcpClient(hooks);
      state.opened.push(client);
      return client;
    });
    return state;
  }

  function refused(): Error {
    return Object.assign(new Error("Unable to connect."), { code: "ConnectionRefused" });
  }

  const remotes: McpServerConfig[] = [
    { type: "http", url: "https://harbor.example/mcp" },
    { type: "sse", url: "https://harbor.example/sse" },
    { type: "ws", url: "wss://harbor.example/mcp" },
  ];

  it.each(
    remotes,
  )("a dropped $type connection is dialed at once, then after 1, 2, 4 and 8 seconds", async (remote) => {
    const spawner = flakySpawner(refused);
    const first = await clientFor("harbor", remote);
    spawner.refusing = true;

    first.close();
    await clock.passUntil(4);
    await until(() => mcpServerStatuses(["harbor"])[0]?.status === "failed", "the last attempt");

    expect(spawner.attempts).toBe(1 + 5);
    expect(clock.requested).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it("a dropped remote connection stays pending until an attempt brings it back", async () => {
    const remote = remotes[0]!;
    const spawner = flakySpawner(refused);
    const first = await clientFor("harbor", remote);
    spawner.refusing = true;

    first.close();
    await clock.passNext();
    expect(mcpServerStatuses(["harbor"])[0]?.status).toBe("pending");
    expect(isSessionClientRedialing("harbor", remote)).toBe(true);

    spawner.refusing = false;
    await clock.passNext();
    await until(() => mcpServerStatuses(["harbor"])[0]?.status === "connected", "the connection");

    expect(openSessionClient("harbor", remote)).toBe(spawner.opened[1] ?? null);
    expect(isSessionClientRedialing("harbor", remote)).toBe(false);
    expect(clock.requested).toEqual([1_000, 2_000]);
  });

  it("whoever asks for a server being dialed again waits on that instead of dialing on their own", async () => {
    const remote = remotes[0]!;
    const spawner = flakySpawner(refused);
    const first = await clientFor("harbor", remote);
    spawner.refusing = true;
    first.close();
    await until(() => clock.pending() === 1, "the first wait");

    const asked = clientFor("harbor", remote);
    spawner.refusing = false;
    await clock.passNext();

    expect(await asked).toBe(spawner.opened[1]!);
    expect(spawner.attempts).toBe(3);
  });

  it("a local connection that ends is not dialed again", async () => {
    const spawner = flakySpawner(refused);
    const first = await clientFor("lantern", config);

    first.close();

    expect(mcpServerStatuses(["lantern"])).toEqual([{ name: "lantern", status: "failed" }]);
    expect(isSessionClientRedialing("lantern", config)).toBe(false);
    expect(spawner.attempts).toBe(1);
    expect(clock.requested).toEqual([]);
  });

  it("dropping a connection while it is dialed again stops the attempts", async () => {
    const remote = remotes[0]!;
    const spawner = flakySpawner(refused);
    const first = await clientFor("harbor", remote);
    spawner.refusing = true;
    first.close();
    await until(() => clock.pending() === 1, "the first wait");

    await dropClient("harbor", remote);

    expect(clock.pending()).toBe(0);
    expect(spawner.attempts).toBe(2);
    expect(isSessionClientRedialing("harbor", remote)).toBe(false);
  });

  it.each([
    remotes[0]!,
    remotes[1]!,
  ])("a $type first connection that fails in passing is tried again after 1, 2 and 4 seconds", async (remote) => {
    const spawner = flakySpawner(refused);
    spawner.refusing = true;

    await expect(clientFor("harbor", remote)).rejects.toThrow("Unable to connect.");
    expect(mcpServerStatuses(["harbor"])[0]?.status).toBe("pending");
    await clock.passUntil(3);
    await until(() => mcpServerStatuses(["harbor"])[0]?.status === "failed", "the last retry");

    expect(spawner.attempts).toBe(1 + 3);
    expect(clock.requested).toEqual([1_000, 2_000, 4_000]);
  });

  it.each([
    {
      label: "a refusal for good",
      failure: () => new Error("MCP `initialize` error: bad request"),
    },
    {
      label: "a sign-in refusal",
      failure: () =>
        new UnauthorizedError({
          message: "HTTP 401",
          challenge: { resourceMetadataUrl: null, scope: null },
        }),
    },
  ])("a first connection that meets $label is not tried again", async ({ failure }) => {
    const spawner = flakySpawner(failure);
    spawner.refusing = true;

    await expect(clientFor("harbor", remotes[0]!)).rejects.toThrow();

    expect(spawner.attempts).toBe(1);
    expect(clock.requested).toEqual([]);
  });

  it("a websocket first connection that fails is not tried again", async () => {
    const spawner = flakySpawner(refused);
    spawner.refusing = true;

    await expect(clientFor("harbor", remotes[2]!)).rejects.toThrow("Unable to connect.");

    expect(mcpServerStatuses(["harbor"])).toEqual([{ name: "harbor", status: "failed" }]);
    expect(serverConnectionFailure("harbor")).toEqual({
      code: "ECONNREFUSED",
      message: "ECONNREFUSED: Unable to connect.",
    });
    expect(spawner.attempts).toBe(1);
  });

  it("identifies each spell of connecting, so a server that begins again reads as new", async () => {
    let refuse = false;
    setMcpClientSpawnerForTests(async (_name, _config, hooks) => {
      if (refuse) throw new Error("fixture refused the connection");
      return new ObservedMcpClient(hooks);
    });
    const first = clientFor("lantern", config);
    const firstSpell = connectingSpell("lantern");
    expect(firstSpell).toBeNumber();
    expect(connectingSpell("lantern")).toBe(firstSpell);
    await first;
    expect(connectingSpell("lantern")).toBeNull();
    await dropClient("lantern", config);
    refuse = true;
    const second = clientFor("lantern", config).catch(() => {});
    expect(connectingSpell("lantern")).toBeNumber();
    expect(connectingSpell("lantern")).not.toBe(firstSpell);
    await second;
  });

  it("keeps a failure's text quotable: quotes, controls and long runs are folded", async () => {
    setMcpClientSpawnerForTests(async () => {
      throw new Error(`refused "here";\n<tag>${"x".repeat(600)}`);
    });
    await expect(clientFor("quarry", config)).rejects.toThrow("refused");
    const message = serverConnectionFailure("quarry")?.message ?? "";
    expect(message.startsWith("refused here tag xxx")).toBe(true);
    expect(message).not.toMatch(/["<>;\n]/);
    expect(message.endsWith("…")).toBe(true);
    expect(message.length).toBe(501);
  });
});
