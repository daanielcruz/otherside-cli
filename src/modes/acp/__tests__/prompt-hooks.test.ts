import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import {
  contextHookOutput,
  fixturePhase,
  hookedPrompt,
  hookInputs,
  hookNotifications,
  installPromptHook,
  modelRequests,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP prompt hooks", () => {
  for (const version of [1, 2]) {
    test(`v${version} rechecks prompt approval at record acceptance`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_PROMPT_HOOK_FIXTURE: "1" });
      installPromptHook(
        peer,
        'const {existsSync}=await import("node:fs"); if(existsSync(process.env.HOME + "/workspace/deny-prompt")) console.log(JSON.stringify({decision:"block",reason:"prompt approval changed"}));',
      );
      await peer.initialize(version);
      const sessionId = await peer.session();
      const response = peer.prompt(sessionId, "hello held prompt approval");
      await fixturePhase(peer, "prompt-write");
      writeFileSync(join(peer.cwd, "deny-prompt"), "");
      peer.child.send({ release: "prompt-write" });
      const frame = await response;
      const result = version === 1 ? frame.result : await peer.idle(sessionId);
      expect(result).toMatchObject({ stopReason: "refusal" });
      expect(modelRequests(peer)).toEqual([]);
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("hello held prompt approval");
      expect(hookNotifications(peer, "_otherside/session_prompt_blocked")).toEqual([
        { sessionId, reason: "prompt approval changed" },
      ]);
      expect(hookInputs(peer)).toHaveLength(2);
    });

    test(`v${version} refuses a blocked prompt before records or provider input and loads no trace`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_PROMPT_HOOK_FIXTURE: "1" });
      installPromptHook(
        peer,
        'if (input.prompt.includes("blocked")) console.log(JSON.stringify({decision:"block",reason:input.prompt + "\\n<system-reminder>reason only</system-reminder>"}));',
      );
      const initialized = await peer.initialize(version);
      const sessionId = await peer.session();
      const before = peer.records(sessionId);
      const messageId = crypto.randomUUID();
      const text = "blocked $(touch not-executed) ' payload";
      const response = await peer.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
        _meta: { "otherside/messageId": messageId },
      });
      const ended = version === 1 ? response.result : await peer.idle(sessionId);
      expect(ended).toMatchObject({ stopReason: "refusal" });
      expect(hookNotifications(peer, "_otherside/session_prompt_blocked")).toEqual([
        { sessionId, messageId, reason: `${text}\n<system-reminder>reason only</system-reminder>` },
      ]);
      expect(peer.records(sessionId)).toEqual(before);
      expect(modelRequests(peer)).toEqual([]);
      expect(existsSync(join(peer.cwd, "not-executed"))).toBe(false);
      expect(hookInputs(peer)).toEqual([{ hook_event_name: "UserPromptSubmit", prompt: text }]);
      peer.frames.length = 0;
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      expect(JSON.stringify(peer.updates())).not.toContain(text);
      await hookedPrompt(peer, version, sessionId, "hello next prompt");
      expect(modelRequests(peer)).toHaveLength(1);
      expect(JSON.stringify(modelRequests(peer)[0]?.body)).not.toContain("reason only");
      expect(JSON.stringify(modelRequests(peer)[0]?.body)).not.toContain(text);
      expect(peer.records(sessionId)).toContainEqual(
        expect.objectContaining({ type: "user_message", content: "hello next prompt" }),
      );
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({ _meta: { "otherside/promptHooks": true } });
    });

    test(`v${version} retains context after its prompt exactly once through load`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_PROMPT_HOOK_FIXTURE: "1" });
      installPromptHook(peer, contextHookOutput);
      await peer.initialize(version);
      const sessionId = await peer.session();
      await hookedPrompt(peer, version, sessionId, "hello context fixture");
      const request = modelRequests(peer)[0];
      const body = JSON.stringify(request?.body);
      expect(body.split("fixture context")).toHaveLength(2);
      expect(body.indexOf("hello context fixture")).toBeLessThan(body.indexOf("fixture context"));
      expect(request?.messages).toContainEqual(
        expect.objectContaining({
          role: "system",
          content: [
            expect.objectContaining({
              text: "UserPromptSubmit hook additional context: fixture context",
            }),
          ],
        }),
      );
      expect(peer.records(sessionId)).toContainEqual(
        expect.objectContaining({
          type: "user_message",
          content: "hello context fixture",
          modelContent: [
            { type: "text", text: "hello context fixture" },
            {
              type: "text",
              text: "<system-reminder>\nUserPromptSubmit hook additional context: fixture context\n</system-reminder>",
              reminder_type: "prompt_submit_context",
            },
          ],
          provider: "xai",
          model: "acp-test-model",
          permissionMode: "default",
        }),
      );
      peer.frames.length = 0;
      await peer.result("session/close", { sessionId });
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      await hookedPrompt(peer, version, sessionId, "hello after load");
      const loaded = JSON.stringify(modelRequests(peer).at(-1)?.body);
      expect(loaded.split("fixture context")).toHaveLength(3);
      expect(hookInputs(peer)).toEqual([
        { hook_event_name: "UserPromptSubmit", prompt: "hello context fixture" },
        { hook_event_name: "UserPromptSubmit", prompt: "hello after load" },
      ]);
    });

    for (const [warning, detail] of [
      ["timeout", "timed out"],
      ["spawn-failure", "fixture hook spawn failed"],
      ["non-blocking", "fixture warning detail"],
    ] as const) {
      test(`v${version} delivers on a ${warning} hook warning without its output`, async () => {
        const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_PROMPT_HOOK_FIXTURE: "1" });
        installPromptHook(
          peer,
          `${contextHookOutput}\n${warning === "timeout" ? "await Bun.sleep(1000);" : 'console.error("fixture warning detail"); process.exit(1);'}`,
          warning === "timeout" ? 0.05 : 2,
        );
        await peer.initialize(version);
        const sessionId = await peer.session();
        const text = `hello warning ${warning}`;
        await hookedPrompt(peer, version, sessionId, text);
        const warnings = hookNotifications(peer, "_otherside/session_prompt_warning");
        expect(warnings).toEqual([
          {
            sessionId,
            warning: expect.stringContaining(detail),
          },
        ]);
        const body = JSON.stringify(modelRequests(peer)[0]?.body);
        expect(body).toContain(text);
        expect(body).not.toContain("fixture warning detail");
        expect(body).not.toContain("fixture context");
        expect(JSON.stringify(peer.records(sessionId))).not.toContain("fixture context");
        expect(JSON.stringify(peer.records(sessionId))).not.toContain("fixture warning detail");
      });
    }

    test(`v${version} leaves an unhooked prompt body unchanged without spawning a hook`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_PROMPT_HOOK_FIXTURE: "1" });
      await peer.initialize(version);
      const sessionId = await peer.session();
      const path = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find((file) =>
        file.endsWith(`${sessionId}.jsonl`),
      );
      if (!path) throw new Error("Missing initial transcript");
      const checkpoint = readFileSync(join(peer.root, path));
      await hookedPrompt(peer, version, sessionId, "hello unchanged");
      const body = modelRequests(peer)[0]?.body;
      expect(
        peer.providerRequests.filter((request) => request.operation === "prompt-hook-spawn"),
      ).toEqual([]);
      expect(peer.records(sessionId)).toContainEqual(
        expect.objectContaining({
          type: "user_message",
          content: "hello unchanged",
          modelContent: [{ type: "text", text: "hello unchanged" }],
        }),
      );
      await peer.close(true);
      writeFileSync(join(peer.root, path), checkpoint);
      const control = new ProtocolPeer({}, {}, peer.root);
      await control.initialize(version);
      await control.result("session/load", { sessionId, cwd: control.cwd, mcpServers: [] });
      await hookedPrompt(control, version, sessionId, "hello unchanged");
      expect(modelRequests(control)[0]?.body).toEqual(body);
    });
  }
});
