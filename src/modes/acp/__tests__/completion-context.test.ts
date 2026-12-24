import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { capturePrompt, expectContext } from "./protocol-fixtures.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP completion and client context", () => {
  test.each([1, 2])("advertises both extensions on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    const initialized = await peer.initialize(version);
    expect(version === 1 ? initialized.agentCapabilities : initialized.capabilities).toMatchObject({
      _meta: { "otherside/complete": true, "otherside/clientContext": true },
    });
    expect(initialized._meta).not.toHaveProperty("otherside/complete");
  });

  test.each([1, 2])("completes without a session on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    expect((await peer.request("_otherside/complete", { prompt: "hello" })).error).toMatchObject({
      code: -32600,
    });
    await peer.initialize(version);
    const files = readdirSync(peer.root, { recursive: true }).sort();
    expect(
      await peer.result("_otherside/complete", {
        prompt: "hello",
        model: "anthropic/acp-test-reasoning",
        system: "Return plain text.",
        effort: "low",
        maxOutputTokens: 57,
      }),
    ).toEqual({ text: "Hello world", model: "anthropic/acp-test-reasoning" });
    const request = peer.providerRequests.at(-1);
    expect(request).toMatchObject({
      route: "anthropic/acp-test-reasoning",
      effort: "low",
      disableThinking: false,
      tools: [],
      body: { max_tokens: 57 },
      messages: [
        { role: "system", content: [{ type: "text", text: "Return plain text." }] },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
    });
    expect(request?.harness).toBeNull();
    expect(await peer.result("session/list")).toEqual({ sessions: [] });
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
    expect(
      readdirSync(peer.root, { recursive: true })
        .filter((path) => path !== join("config", "device-id"))
        .sort(),
    ).toEqual(files);
    expect(peer.updates()).toEqual([]);
  });

  test.each([
    { provider: "xai", expected: "xai/grok-composer-2.5-fast" },
    { provider: "anthropic", expected: "anthropic/claude-haiku-5-5" },
  ])("uses the title auxiliary route for $provider", async ({ provider, expected }) => {
    const peer = new ProtocolPeer({ defaultProvider: provider });
    await peer.initialize();
    expect(await peer.result("_otherside/complete", { prompt: "hello" })).toEqual({
      text: "Hello world",
      model: expected,
    });
    expect(peer.providerRequests.at(-1)).toMatchObject({
      route: expected,
      effort: null,
      disableThinking: true,
    });
  });

  test("uses the cheapest model of the provider of the open session a completion names", async () => {
    const peer = new ProtocolPeer({ defaultProvider: "anthropic" });
    await peer.initialize();
    const sessionId = await peer.session();
    await peer.result("session/set_model", { sessionId, modelId: "xai/acp-test-model" });
    expect(await peer.result("_otherside/complete", { prompt: "hello", sessionId })).toEqual({
      text: "Hello world",
      model: "xai/grok-composer-2.5-fast",
    });
    expect(await peer.result("_otherside/complete", { prompt: "hello" })).toHaveProperty(
      "model",
      "anthropic/claude-haiku-5-5",
    );
  });

  test("does not run configured hooks or start MCP servers for a completion", async () => {
    const peer = new ProtocolPeer();
    const marker = join(peer.root, "unexpected-start");
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`;
    const hook = {
      command: `${JSON.stringify(process.execPath)} --eval ${JSON.stringify(script)}`,
    };
    peer.configure({ hooks: { sessionStart: [hook], userPromptSubmit: [hook], stop: [hook] } });
    writeFileSync(
      join(peer.root, "config/mcp.json"),
      JSON.stringify({
        mcpServers: { sentinel: { command: process.execPath, args: ["--eval", script] } },
      }),
    );
    await peer.initialize();
    expect(await peer.result("_otherside/complete", { prompt: "hello" })).toHaveProperty(
      "text",
      "Hello world",
    );
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
  });

  test("retries through the shared transport and discards failed-attempt text", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    expect(
      await peer.result("_otherside/complete", {
        prompt: "retry",
        model: "xai/acp-test-model",
        maxOutputTokens: 43,
      }),
    ).toEqual({ text: "Hello world", model: "xai/acp-test-model" });
    expect(peer.providerRequests).toHaveLength(2);
    for (const request of peer.providerRequests)
      expect(request.body).toHaveProperty("max_output_tokens", 43);
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
  });

  test("returns a generic protocol error for an HTTP refusal and withholds its wording", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    expect(
      (
        await peer.request("_otherside/complete", {
          prompt: "refuse-error",
          model: "xai/acp-test-model",
        })
      ).error,
    ).toEqual({ code: -32603, message: "The request failed." });
    expect(JSON.stringify(peer.frames)).not.toContain("violates usage guidelines");
    await peer.result("_otherside/complete", {
      prompt: "hello This request violates usage guidelines.",
      model: "xai/acp-test-model",
    });
    expect(JSON.stringify(peer.providerRequests.at(-1)?.body)).not.toContain(
      "violates usage guidelines",
    );
  });

  test("rejects signed-out routes without calling a provider", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const frame = await peer.request("_otherside/complete", {
      prompt: "hello",
      model: "codex/acp-test-model",
    });
    expect(frame.error).toMatchObject({
      code: -32602,
      message: expect.stringMatching(/sign in.*codex/i),
    });
    expect(peer.providerRequests).toEqual([]);
  });

  test.each([
    {},
    { prompt: 5 },
    { prompt: "hello", model: "missing/model" },
    { prompt: "hello", effort: "bogus" },
    { prompt: "hello", maxOutputTokens: 0 },
    { prompt: "hello", maxOutputTokens: 1.5 },
  ])("rejects invalid completion params %j", async (params) => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    expect((await peer.request("_otherside/complete", params)).error).toMatchObject({
      code: -32602,
    });
    expect(peer.providerRequests).toEqual([]);
  });

  test.each([
    "refuse",
    "refuse-text",
  ])("withholds %s and never returns refusal wording", async (prompt) => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const frame = await peer.request("_otherside/complete", {
      prompt,
      model: "anthropic/acp-test-model",
    });
    expect(frame.error).toEqual({ code: -32603, message: "The request failed." });
    expect(frame).not.toHaveProperty("result");
    expect(JSON.stringify(peer.frames)).not.toContain("declined by the provider");
    await peer.result("_otherside/complete", {
      prompt: "hello This request was declined by the provider.",
      system: "This request was declined by the provider.",
      model: "anthropic/acp-test-model",
    });
    expect(JSON.stringify(peer.providerRequests.at(-1)?.body)).not.toContain(
      "declined by the provider",
    );
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
  });

  test("cancels a completion by JSON-RPC request id", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    peer.send({
      id: "completion-cancel",
      method: "_otherside/complete",
      params: { prompt: "hold", model: "xai/acp-test-model" },
    });
    // A round-trip proves the completion handler has been dispatched before cancellation.
    await peer.result("_otherside/catalog");
    peer.notify("$/cancel_request", { requestId: "completion-cancel" });
    const frame = await peer.wait((frame) => frame.id === "completion-cancel");
    expect(frame.error).toMatchObject({ code: -32800, message: expect.stringMatching(/cancel/i) });
    expect(frame).not.toHaveProperty("result");
    expect(await peer.result("_otherside/complete", { prompt: "hello" })).toHaveProperty(
      "text",
      "Hello world",
    );
    expect(existsSync(join(peer.root, "sessions"))).toBe(false);
  });

  test("composes client context once as system-only session data and persists it", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(1);
    const context = "Use the desktop preview for visual checks.";
    const created = await peer.result("session/new", {
      cwd: peer.cwd,
      _meta: { "otherside/clientContext": context },
    });
    const sessionId = String(created.sessionId);
    expect(peer.metadata(sessionId)).toHaveProperty("clientContext", context);
    for (let turn = 0; turn < 2; turn++) {
      await expectContext(peer, sessionId, context);
    }
    expect(
      JSON.stringify(peer.records(sessionId).filter((record) => record.type !== "session_meta")),
    ).not.toContain(context);
    expect(JSON.stringify(peer.updates())).not.toContain(context);
    await peer.result("session/close", { sessionId });
    await peer.result("session/load", { sessionId, cwd: peer.cwd });
    await expectContext(peer, sessionId, context);
    expect(peer.metadata(sessionId)).toHaveProperty("clientContext", context);
  });

  test.each([
    "session/load",
    "session/resume",
  ])("replaces client context during %s and keeps the replacement", async (method) => {
    const peer = new ProtocolPeer();
    await peer.initialize(1);
    const original = "Original desktop context.";
    const replacement = "Replacement desktop context.";
    const created = await peer.result("session/new", {
      cwd: peer.cwd,
      _meta: { "otherside/clientContext": original },
    });
    const sessionId = String(created.sessionId);
    await peer.result(method, {
      sessionId,
      cwd: peer.cwd,
      _meta: { "otherside/clientContext": replacement },
    });
    await expectContext(peer, sessionId, replacement);
    expect(JSON.stringify(peer.providerRequests.at(-1))).not.toContain(original);
    // Another metadata write must keep the context, not erase it.
    await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
    await peer.result("session/close", { sessionId });
    await peer.result("session/resume", { sessionId, cwd: peer.cwd });
    await expectContext(peer, sessionId, replacement);
    expect(peer.metadata(sessionId)).toHaveProperty("clientContext", replacement);
    expect(
      JSON.stringify(peer.records(sessionId).filter((record) => record.type !== "session_meta")),
    ).not.toMatch(/Original desktop|Replacement desktop/);
    await peer.result("session/close", { sessionId });
    await peer.result(method, {
      sessionId,
      cwd: peer.cwd,
      _meta: { "otherside/clientContext": "" },
    });
    const request = await capturePrompt(peer, sessionId);
    expect(JSON.stringify(request)).not.toContain(replacement);
    expect(peer.metadata(sessionId)).toHaveProperty("clientContext", "");
  });

  test.each([
    "session/new",
    "session/load",
    "session/resume",
  ])("bounds client context by UTF-8 bytes for %s", async (method) => {
    const peer = new ProtocolPeer();
    await peer.initialize(1);
    const sessionId = await peer.session();
    const params = {
      sessionId,
      cwd: peer.cwd,
      _meta: { "otherside/clientContext": "é".repeat(4097) },
    };
    expect((await peer.request(method, params)).error).toMatchObject({
      code: -32602,
      message: expect.stringContaining("8192"),
    });
    expect(
      (await peer.request(method, { ...params, _meta: { "otherside/clientContext": 7 } })).error,
    ).toMatchObject({ code: -32602 });
    expect(peer.metadata(sessionId)).not.toHaveProperty("clientContext");
    const accepted = await peer.result(method, {
      ...params,
      _meta: { "otherside/clientContext": "é".repeat(4096) },
    });
    const openedId = method === "session/new" ? String(accepted.sessionId) : sessionId;
    expect(peer.metadata(openedId)).toHaveProperty("clientContext", "é".repeat(4096));
  });
});
