import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OAuthFlowOptions, setMcpOAuthFlowStarterForTests } from "@/kernel/mcp/oauth/flow.ts";
import { patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import {
  handleMcpAuthKey,
  initialMcpAuthState,
  type McpAuthOutcome,
  type McpAuthState,
  startMcpAuthentication,
} from "@/ui/panels/mcp/authentication.ts";

const SERVER = "fixture";
const SERVER_URL = "https://example.test/mcp";
const AUTHORIZE_URL = "https://example.test/authorize";

let isolatedEnv: IsolatedTestEnv | undefined;
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-auth-state-"));
  isolatedEnv = isolateTestEnv({ root: directory, configDir: directory, remoteHomeDir: directory });
});
afterEach(() => {
  setMcpOAuthFlowStarterForTests(null);
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(directory);
});

interface Recorded {
  states: McpAuthState[];
  outcomes: McpAuthOutcome[];
}

async function runFlow(
  done: Promise<{ kind: "saved"; expiresAt: number } | { kind: "failed"; reason: string }>,
): Promise<Recorded> {
  setMcpOAuthFlowStarterForTests(async () => ({
    authUrl: AUTHORIZE_URL,
    callbackPort: 8123,
    submitCallbackUrl: () => {},
    checkCallbackUrl: () => undefined,
    done,
  }));
  const recorded: Recorded = { states: [], outcomes: [] };
  await startMcpAuthentication({
    serverName: SERVER,
    baseUrl: SERVER_URL,
    scope: undefined,
    controller: new AbortController(),
    sequence: 1,
    isCurrent: () => true,
    setSubmit: () => {},
    setAuth: (state) => recorded.states.push(state),
    settle: (outcome) => recorded.outcomes.push(outcome),
  });
  return recorded;
}

function key(name: string, sequence?: string): KeyEventData {
  return { name, sequence, ctrl: false, meta: false, shift: false } as KeyEventData;
}

describe("MCP sign-in flow", () => {
  test("shows the authorize URL, then settles a saved sign-in", async () => {
    const recorded = await runFlow(Promise.resolve({ kind: "saved", expiresAt: 0 }));

    expect(recorded.states).toEqual([{ ...initialMcpAuthState(SERVER), url: AUTHORIZE_URL }]);
    expect(recorded.outcomes).toEqual([{ kind: "saved" }]);
  });

  test("settles a refused sign-in with the provider's reason", async () => {
    const recorded = await runFlow(
      Promise.resolve({ kind: "failed", reason: "OAuth error: access_denied" }),
    );

    expect(recorded.outcomes).toEqual([{ kind: "failed", message: "OAuth error: access_denied" }]);
  });

  test("a flow that was cancelled meanwhile settles nothing", async () => {
    setMcpOAuthFlowStarterForTests(async () => ({
      authUrl: AUTHORIZE_URL,
      callbackPort: 8123,
      submitCallbackUrl: () => {},
      checkCallbackUrl: () => undefined,
      done: Promise.resolve({ kind: "failed", reason: "aborted" }),
    }));
    const outcomes: McpAuthOutcome[] = [];
    let current = true;
    await startMcpAuthentication({
      serverName: SERVER,
      baseUrl: SERVER_URL,
      scope: undefined,
      controller: new AbortController(),
      sequence: 1,
      isCurrent: () => current,
      setSubmit: () => {},
      setAuth: () => {
        current = false;
      },
      settle: (outcome) => outcomes.push(outcome),
    });

    expect(outcomes).toEqual([]);
  });

  test.each(["failed", "throw"])("redacts credentials from %s reasons", async (failure) => {
    const secrets = [
      "fixture-client-secret",
      "fixture-access-token",
      "fixture-refresh-token",
      "fixture-unrecorded-secret",
    ];
    await patchOAuthRecord(
      SERVER,
      {
        client: { clientId: "fixture-client", clientSecret: secrets[0]! },
        token: {
          accessToken: secrets[1]!,
          refreshToken: secrets[2]!,
          tokenType: "Bearer",
          obtainedAt: 1,
        },
      },
      SERVER_URL,
    );
    const reason = `${secrets[0]} ${secrets[1]} ${secrets[2]} {"client_secret":"${secrets[3]}"}`;
    setMcpOAuthFlowStarterForTests(async () => {
      if (failure === "throw") throw new Error(reason);
      return {
        authUrl: AUTHORIZE_URL,
        callbackPort: 8123,
        submitCallbackUrl: () => {},
        checkCallbackUrl: () => undefined,
        done: Promise.resolve({ kind: "failed", reason }),
      };
    });
    const outcomes: McpAuthOutcome[] = [];
    await startMcpAuthentication({
      serverName: SERVER,
      baseUrl: SERVER_URL,
      scope: undefined,
      controller: new AbortController(),
      sequence: 1,
      isCurrent: () => true,
      setSubmit: () => {},
      setAuth: () => {},
      settle: (outcome) => outcomes.push(outcome),
    });

    const displayed = JSON.stringify(outcomes);
    for (const secret of secrets) expect(displayed).not.toContain(secret);
    expect(displayed).toContain("[REDACTED]");
  });
});

describe("MCP sign-in from a challenge", () => {
  test("the resource metadata URL and scope from the server's 401 reach the flow", async () => {
    let captured: OAuthFlowOptions | undefined;
    setMcpOAuthFlowStarterForTests(async (options) => {
      captured = options;
      return {
        authUrl: AUTHORIZE_URL,
        callbackPort: 8123,
        submitCallbackUrl: () => {},
        checkCallbackUrl: () => undefined,
        done: Promise.resolve({ kind: "failed", reason: "fixture" }),
      };
    });
    const challenge = {
      resourceMetadataUrl: "https://example.test/.well-known/oauth-protected-resource",
      scope: "files:read",
    };

    await startMcpAuthentication({
      serverName: SERVER,
      baseUrl: SERVER_URL,
      scope: undefined,
      challenge,
      controller: new AbortController(),
      sequence: 1,
      isCurrent: () => true,
      setSubmit: () => {},
      setAuth: () => {},
      settle: () => {},
    });

    expect(captured?.challenge).toEqual(challenge);
  });
});

describe("MCP sign-in keys", () => {
  function press(
    auth: McpAuthState,
    pressed: KeyEventData,
  ): { auth: McpAuthState; submitted: string[]; cancelled: boolean } {
    const result = { auth, submitted: [] as string[], cancelled: false };
    handleMcpAuthKey({
      key: pressed,
      auth,
      submit: (input) => result.submitted.push(input),
      setAuth: (next) => {
        result.auth = next;
      },
      cancel: () => {
        result.cancelled = true;
      },
    });
    return result;
  }

  test("typing waits for the authorize URL, then fills the paste field", () => {
    const starting = initialMcpAuthState(SERVER);
    expect(press(starting, key("x", "x")).auth.pasted).toBe("");

    const waiting = { ...starting, url: AUTHORIZE_URL };
    expect(press(waiting, key("x", "x")).auth.pasted).toBe("x");
  });

  test("Enter hands the pasted redirect URL to the flow and clears the field", () => {
    const pasted = "http://127.0.0.1:8123/oauth/callback?code=abc&state=xyz";
    const result = press(
      { ...initialMcpAuthState(SERVER), url: AUTHORIZE_URL, pasted },
      key("return"),
    );

    expect(result.submitted).toEqual([pasted]);
    expect(result.auth.pasted).toBe("");
  });

  test("Enter on an empty field does nothing", () => {
    const result = press({ ...initialMcpAuthState(SERVER), url: AUTHORIZE_URL }, key("return"));
    expect(result.submitted).toEqual([]);
  });

  test("left goes back", () => {
    expect(press(initialMcpAuthState(SERVER), key("left")).cancelled).toBe(true);
  });
});
