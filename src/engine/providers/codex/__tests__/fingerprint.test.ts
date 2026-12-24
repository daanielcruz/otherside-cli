import { describe, expect, it } from "bun:test";
import {
  buildHeaders,
  CODEX_APP_VERSION,
  CODEX_CLI_VERSION,
  macProductVersion,
  ORIGINATOR_HTTP,
  routingHint,
} from "@/engine/providers/codex/fingerprint.ts";
import { buildCodexRequestMetadata } from "@/engine/providers/codex/metadata.ts";
import { MODELS } from "@/engine/providers/codex/models.ts";
import { buildWsFrame, buildWsPrewarmFrame } from "@/engine/providers/codex/transport/ws-frames.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

/**
 * Header names the responses upgrade carries.
 * `Host` is set by the socket pool and `sec-websocket-extensions` is written by
 * the websocket library when it offers permessage-deflate, so neither is built here.
 */
const UPGRADE_HEADERS_FROM_TRANSPORT = ["Host", "sec-websocket-extensions"] as const;

const UPGRADE_HEADERS = [
  "authorization",
  "chatgpt-account-id",
  "connection",
  "host",
  "openai-beta",
  "originator",
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-version",
  "session-id",
  "thread-id",
  "upgrade",
  "user-agent",
  "version",
  "x-client-request-id",
  "x-codex-beta-features",
  "x-codex-routing-hint",
  "x-codex-turn-metadata",
  "x-codex-window-id",
] as const;

const TURN_METADATA_KEYS = [
  "agent_name",
  "auto_review_enabled",
  "context_window_id",
  "installation_id",
  "node_repl_auto_review_required",
  "node_repl_disabled",
  "request_kind",
  "sandbox",
  "sandbox_mode",
  "session_id",
  "thread_id",
  "root_turn_id",
  "analytics_enabled",
  "model",
  "reasoning_effort",
  "turn_id",
  "window_id",
  "window_number",
] as const;

const CTX: RequestContext = {
  provider: "codex",
  model: "gpt-6-astra",
  effort: "medium",
  permissionMode: "default",
  sessionId: "session-fixture",
  cwd: "/workspace/fixture",
  turnId: "turn-fixture",
};

function upgradeHeaders(ctx: RequestContext = CTX): Record<string, string> {
  const requestMetadata = buildCodexRequestMetadata({
    ctx,
    installationId: "installation-fixture",
    mainSessionId: ctx.sessionId,
    mainThreadId: "thread-fixture",
    windowGeneration: 0,
    requestKind: "turn",
  });
  return buildHeaders({
    bearer: "Bearer fixture-token",
    accountId: "account-fixture",
    requestMetadata,
    transport: "ws",
    wsKey: "fixture-websocket-key",
    model: ctx.model,
  });
}

describe("codex responses upgrade fingerprint", () => {
  it("emits exactly the captured upgrade header names", () => {
    const built = Object.keys(upgradeHeaders()).map((name) => name.toLowerCase());
    const onTheWire = [...built, ...UPGRADE_HEADERS_FROM_TRANSPORT.map((n) => n.toLowerCase())];

    expect([...onTheWire].sort()).toEqual([...UPGRADE_HEADERS].sort());
  });

  it("declares the client version and the single managed beta feature", () => {
    const headers = upgradeHeaders();

    expect(headers.version).toBe(CODEX_CLI_VERSION);
    expect(headers["x-codex-beta-features"]).toBe("remote_compaction_v2");
  });

  it.each([
    ...MODELS.map((model) => model.id),
    "classic-model",
  ])("signals the request protocol for %s in HTTP and WebSocket turns", (model) => {
    const ctx = { ...CTX, model };
    const metadata = buildCodexRequestMetadata({
      ctx,
      installationId: "installation-fixture",
      mainSessionId: ctx.sessionId,
      mainThreadId: "thread-fixture",
      windowGeneration: 0,
      requestKind: "turn",
    });
    const expected = model === "classic-model" ? undefined : "true";
    const headers = buildHeaders({
      bearer: "Bearer fixture-token",
      requestMetadata: metadata,
      transport: "http",
      model,
    });
    expect(headers["x-openai-internal-codex-responses-lite"]).toBe(expected);
    expect(upgradeHeaders(ctx)["x-openai-internal-codex-responses-lite"]).toBeUndefined();
    const body = {
      model,
      parallel_tool_calls: false,
      reasoning: { effort: "high", ...(expected ? { context: "all_turns" } : {}) },
      input: [{ role: "user", content: "hello" }],
    };
    const frame = buildWsFrame(body, metadata);
    if (expected === undefined) {
      expect(frame.client_metadata).not.toHaveProperty(
        "ws_request_header_x_openai_internal_codex_responses_lite",
      );
    } else {
      expect(frame.client_metadata).toMatchObject({
        ws_request_header_x_openai_internal_codex_responses_lite: expected,
      });
    }
    expect(metadata.clientMetadata).not.toHaveProperty(
      "ws_request_header_x_openai_internal_codex_responses_lite",
    );
    const prewarm = buildWsPrewarmFrame(body, metadata);
    expect(prewarm).toMatchObject({
      generate: false,
      input: [],
      reasoning: body.reasoning,
      parallel_tool_calls: false,
    });
    expect(prewarm.client_metadata).toEqual(frame.client_metadata);
    expect(body.input).toHaveLength(1);
  });

  it("tells how the main thread's history began and leaves it out for a subagent", () => {
    const historyInitialization = (ctx: RequestContext) =>
      buildCodexRequestMetadata({
        ctx,
        installationId: "fixture",
        mainSessionId: CTX.sessionId,
        mainThreadId: CTX.sessionId,
        windowGeneration: 0,
        requestKind: "turn",
      }).turnMetadata.history_initialization;

    expect(historyInitialization({ ...CTX, historyOrigin: "new" })).toBe("new");
    expect(historyInitialization({ ...CTX, historyOrigin: "cold_resume" })).toBe("cold_resume");
    expect(historyInitialization({ ...CTX, historyOrigin: "cleared" })).toBe("cleared");
    expect(
      historyInitialization({ ...CTX, historyOrigin: "cold_resume", subagentLabel: "review" }),
    ).toBeUndefined();
  });

  it("routes on the wire model", () => {
    expect(upgradeHeaders()["x-codex-routing-hint"]).toBe("model=gpt-6-astra");
    expect(routingHint("gpt-6.2-astra", "priority")).toBe("model=gpt-6.2-astra;tier=priority");
    expect(routingHint("gpt-6.1-terra")).toBe("model=gpt-6.1-terra");
  });

  it("keeps the Desktop identity in the originator and user agent", () => {
    const headers = upgradeHeaders();

    expect(headers.originator).toBe(ORIGINATOR_HTTP);
    expect(headers["User-Agent"]).toContain(`${ORIGINATOR_HTTP}/${CODEX_CLI_VERSION}`);
    expect(headers["User-Agent"]).toContain(`(${ORIGINATOR_HTTP}; ${CODEX_APP_VERSION})`);
  });

  it("names the macOS product version in three parts, not the kernel release", () => {
    const plist = (version: string) =>
      `<plist version="1.0"><dict><key>ProductName</key><string>macOS</string><key>ProductVersion</key><string>${version}</string></dict></plist>`;

    expect(macProductVersion(plist("27.2.1"))).toBe("27.2.1");
    expect(macProductVersion(plist("27.2"))).toBe("27.2.0");
    expect(macProductVersion(plist("27"))).toBe("27.0.0");
    expect(macProductVersion(plist("27.2 beta"))).toBeNull();
    expect(macProductVersion("<plist></plist>")).toBeNull();
    expect(macProductVersion(null)).toBeNull();
  });

  it("includes x-codex-turn-state in HTTP headers and WebSocket client_metadata when present", () => {
    const metadata = buildCodexRequestMetadata({
      ctx: CTX,
      installationId: "installation-fixture",
      mainSessionId: CTX.sessionId,
      mainThreadId: "thread-fixture",
      windowGeneration: 0,
      requestKind: "turn",
    });
    const httpWithout = buildHeaders({
      bearer: "Bearer fixture-token",
      requestMetadata: metadata,
      transport: "http",
      model: CTX.model,
    });
    expect(httpWithout["x-codex-turn-state"]).toBeUndefined();

    const httpWith = buildHeaders({
      bearer: "Bearer fixture-token",
      requestMetadata: metadata,
      transport: "http",
      model: CTX.model,
      turnState: "sticky-token-1",
    });
    expect(httpWith["x-codex-turn-state"]).toBe("sticky-token-1");

    const wsFrame = buildWsFrame({ model: CTX.model, input: [] }, metadata, {
      turnState: "sticky-token-1",
    });
    expect(wsFrame.client_metadata).toMatchObject({
      "x-codex-turn-state": "sticky-token-1",
    });
  });

  it("carries hyphenated identity headers and no installation id", () => {
    const headers = upgradeHeaders();

    expect(headers["session-id"]).toBe("session-fixture");
    expect(headers["thread-id"]).toBe("thread-fixture");
    expect(headers.session_id).toBeUndefined();
    expect(headers["x-codex-installation-id"]).toBeUndefined();
  });

  it("pins the turn metadata keys", () => {
    const metadata = JSON.parse(upgradeHeaders()["x-codex-turn-metadata"] as string);
    const keys = Object.keys(metadata).filter((key) => key !== "turn_started_at_unix_ms");

    expect(keys.sort()).toEqual([...TURN_METADATA_KEYS].sort());
    expect(metadata.agent_name).toBe("/root");
    expect(metadata.window_number).toBe(0);
    expect(metadata.installation_id).toBe("installation-fixture");
    expect(metadata.auto_review_enabled).toBe(false);
    expect(metadata.node_repl_auto_review_required).toBe(true);
    expect(metadata.node_repl_disabled).toBe(false);
  });

  it("derives the sandbox mode from the permission mode", () => {
    const modeFor = (permissionMode: RequestContext["permissionMode"]): string =>
      JSON.parse(upgradeHeaders({ ...CTX, permissionMode })["x-codex-turn-metadata"] as string)
        .sandbox_mode;

    expect(modeFor("default")).toBe("workspace-write");
    expect(modeFor("accept-edits")).toBe("workspace-write");
    expect(modeFor("yolo")).toBe("danger-full-access");
  });

  it("keeps the installation id on the in-frame metadata copy", () => {
    const requestMetadata = buildCodexRequestMetadata({
      ctx: CTX,
      installationId: "installation-fixture",
      mainSessionId: CTX.sessionId,
      mainThreadId: "thread-fixture",
      windowGeneration: 0,
      requestKind: "turn",
    });

    expect(requestMetadata.clientMetadata["x-codex-installation-id"]).toBe("installation-fixture");
    expect(requestMetadata.clientMetadata.session_id).toBe("session-fixture");
    expect(requestMetadata.headerMetadata["x-codex-installation-id"]).toBeUndefined();
  });
});
