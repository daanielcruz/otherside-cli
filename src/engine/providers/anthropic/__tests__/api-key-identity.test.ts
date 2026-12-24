import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  subagentBillingHeader,
  systemBillingHeader,
} from "@/engine/providers/anthropic/preamble.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import { anthropicStream } from "@/engine/providers/anthropic/stream.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { fingerprint } from "../_infra/fingerprint.ts";

// Wire evidence (sanitized probes + captured flows, 2026-10-23): with an API
// key, the interactive CLI identity (`(external, cli)` user-agent plus
// `cc_entrypoint=cli`) is answered 400 "credit balance is too low"; the same
// key and request under the SDK surface identity (`sdk-cli`) is answered 200,
// streaming included. OAuth traffic keeps the interactive CLI identity.

const environmentKeys = ["ANTHROPIC_API_KEY", "OTHERSIDE_ANTHROPIC_API_KEY"] as const;
let savedEnvironment: Array<string | undefined>;
let root: string;
let savedConfigDir: string | undefined;

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "api-key-identity-fixture-session",
    cwd: root,
    agentic: true,
    ...overrides,
  };
}

beforeEach(() => {
  savedEnvironment = environmentKeys.map((key) => process.env[key]);
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), "anthropic-key-identity-"));
  process.env.OTHERSIDE_CONFIG_DIR = root;
  for (const key of environmentKeys) delete process.env[key];
  setRuntimeKind("interactive");
});

afterEach(() => {
  for (const [index, key] of environmentKeys.entries()) {
    const value = savedEnvironment[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  setRuntimeKind(null);
  removeScratch(root);
});

describe("API-key wire identity", () => {
  it("pays interactive requests on the SDK surface, not the blocked CLI identity", () => {
    process.env.ANTHROPIC_API_KEY = "fixture-env-key";
    expect(fingerprint(context()).userAgent).toContain("(external, sdk-cli)");
    expect(systemBillingHeader(STANDARD_SIGN_IN, "fixture")).toContain("cc_entrypoint=sdk-cli;");
  });

  it("keeps subagent attribution and request chaining on the SDK surface", () => {
    process.env.OTHERSIDE_ANTHROPIC_API_KEY = "fixture-env-key";
    expect(
      subagentBillingHeader(STANDARD_SIGN_IN, "fixture", "req_fixture_chain_0123456789"),
    ).toContain("cc_entrypoint=sdk-cli;");
    expect(
      subagentBillingHeader(STANDARD_SIGN_IN, "fixture", "req_fixture_chain_0123456789"),
    ).toContain("cc_is_subagent=true;");
    expect(
      subagentBillingHeader(STANDARD_SIGN_IN, "fixture", "req_fixture_chain_0123456789"),
    ).toContain("cc_prev_req=req_fixture_chain_0123456789;");
  });

  it("keeps the full interactive feature set under the SDK identity", () => {
    process.env.ANTHROPIC_API_KEY = "fixture-env-key";
    const fp = fingerprint(context(), { thinking: { type: "adaptive" } });
    expect(fp.userAgent).toContain("(external, sdk-cli)");
    expect(fp.betaHeaders).toContain("claude-code-20250219");
    expect(fp.betaHeaders).toContain("interleaved-thinking-2025-05-14");
    expect(fp.extraHeaders["x-claude-code-request-class"]).toBe("main");
    expect(fp.extraHeaders["X-Claude-Code-Session-Id"]).toBe(context().sessionId);
  });

  it("keeps the interactive CLI identity when no API key is active", () => {
    expect(fingerprint(context()).userAgent).toContain("(external, cli)");
    expect(systemBillingHeader(STANDARD_SIGN_IN, "fixture")).toContain("cc_entrypoint=cli;");
  });

  it("signs the outgoing stream with the SDK identity for an API key", async () => {
    process.env.ANTHROPIC_API_KEY = "fixture-env-key";
    const originalFetch = globalThis.fetch;
    let sentHeaders = new Headers();
    globalThis.fetch = Object.assign(
      mock(async (_input: string | URL | Request, init?: RequestInit) => {
        sentHeaders = new Headers(init?.headers);
        return new Response(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fixture"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      }),
      { preconnect: originalFetch.preconnect },
    );
    try {
      for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(sentHeaders.get("user-agent")).toContain("(external, sdk-cli)");
    expect(sentHeaders.get("x-api-key")).toBe("fixture-env-key");
    expect(sentHeaders.has("authorization")).toBe(false);
    expect(sentHeaders.get("anthropic-beta")).not.toContain("oauth-2025-04-20");
    expect(sentHeaders.get("anthropic-beta")).toContain("interleaved-thinking-2025-05-14");
  });
});
