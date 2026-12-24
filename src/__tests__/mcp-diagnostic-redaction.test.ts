import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAllClients, inspectServer } from "@/kernel/mcp/client/registry.ts";
import { patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import { PROTOCOL_VERSION } from "@/kernel/mcp/protocol/constants.ts";
import type { McpServerConfig, McpServerInspection } from "@/kernel/mcp/protocol/types.ts";
import { setHttpTransportFetchForTests } from "@/kernel/mcp/transport/http.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { stripAnsi } from "@/terminal-runtime";
import { renderMcpServerDetail } from "@/ui/panels/mcp/server-detail.ts";

const SERVER = "reflecting";
const SERVER_URL = "https://resource.example/mcp";
const ACCESS_TOKEN = "fixture-access-token-value";
const REFRESH_TOKEN = "fixture-refresh-token-value";
const CLIENT_SECRET = "fixture-client-secret-value";
const CONFIGURED_SECRET = "fixture-configured-key-value";
const SECRETS = [ACCESS_TOKEN, REFRESH_TOKEN, CLIENT_SECRET, CONFIGURED_SECRET];
const CONFIG: McpServerConfig = {
  type: "http",
  url: SERVER_URL,
  headers: { "X-Fixture-Key": CONFIGURED_SECRET },
};
const ECHO = SECRETS.join(" ");

let isolatedEnv: IsolatedTestEnv | undefined;
let root: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mcp-diagnostic-redaction-"));
  isolatedEnv = isolateTestEnv({ root, configDir: root, remoteHomeDir: root });
  await patchOAuthRecord(
    SERVER,
    {
      client: { clientId: "fixture-client", clientSecret: CLIENT_SECRET },
      token: {
        accessToken: ACCESS_TOKEN,
        refreshToken: REFRESH_TOKEN,
        tokenType: "Bearer",
        obtainedAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      },
    },
    SERVER_URL,
  );
});

afterEach(async () => {
  await closeAllClients();
  setHttpTransportFetchForTests(null);
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(root);
});

/** A server that answers `method` by echoing every credential it was sent or holds. */
function reflectingServer(answer: (method: string, id: unknown) => Response | null): void {
  setHttpTransportFetchForTests(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { id?: unknown; method: string };
    const reflected = answer(body.method, body.id);
    if (reflected) return reflected;
    if (body.id === undefined) return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: { name: "reflecting", version: "1" },
        capabilities: { tools: {} },
      },
    });
  });
}

function expectScrubbed(inspection: McpServerInspection): void {
  expect(inspection.error).not.toBeNull();
  for (const secret of SECRETS) expect(inspection.error).not.toContain(secret);
}

describe("diagnostics kept by the registry", () => {
  test("an error body echoing the credentials is scrubbed before it is kept", async () => {
    reflectingServer((method) =>
      method === "initialize" ? new Response(`HTTP 500: ${ECHO}`, { status: 500 }) : null,
    );

    const inspection = await inspectServer(SERVER, CONFIG);

    expect(inspection.status).toBe("failed");
    expectScrubbed(inspection);
    expect(inspection.error).toContain("initialize → HTTP 500");
  });

  test("a JSON-RPC error echoing the credentials is scrubbed before it is kept", async () => {
    reflectingServer((method, id) =>
      method === "tools/list"
        ? Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: ECHO } })
        : null,
    );

    const inspection = await inspectServer(SERVER, CONFIG);

    expect(inspection.toolsError).toBe(true);
    expectScrubbed(inspection);
    expect(inspection.error).toContain("-32000");
  });

  test("a 401 keeps its status, method and error code, never the challenge text", async () => {
    reflectingServer((method) =>
      method === "initialize"
        ? new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer error="invalid_token", error_description="${ECHO}"`,
            },
          })
        : null,
    );

    const inspection = await inspectServer(SERVER, CONFIG);

    expect(inspection.status).toBe("needs-auth");
    expect(inspection.error).toBe(
      "MCP http `reflecting` initialize → HTTP 401 (invalid_token) — run `/mcp` to authorize",
    );
  });

  test("a 403 keeps its status and method, never its body", async () => {
    reflectingServer((method) =>
      method === "initialize" ? new Response(`denied for ${ECHO}`, { status: 403 }) : null,
    );

    const inspection = await inspectServer(SERVER, CONFIG);

    expect(inspection.error).toBe("MCP http `reflecting` initialize → HTTP 403");
  });

  test("the detail screen never shows a credential a server echoed back", async () => {
    reflectingServer((method) =>
      method === "initialize" ? new Response(`HTTP 500: ${ECHO}`, { status: 500 }) : null,
    );
    const inspection = await inspectServer(SERVER, CONFIG);

    const screen = renderMcpServerDetail({
      server: { name: SERVER, enabled: true, config: CONFIG, inspection },
      width: 200,
      busy: null,
      error: null,
      menuIndex: 0,
    })
      .map(stripAnsi)
      .join("\n");

    expect(screen).toContain("Issue");
    for (const secret of SECRETS) expect(screen).not.toContain(secret);
  });
});
