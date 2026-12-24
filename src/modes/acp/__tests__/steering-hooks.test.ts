import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  beginHookedSteering,
  fixturePhase,
  heldSteerHook,
  hookInputs,
  installPromptHook,
  modelRequests,
  settleSteering,
  steerChanges,
  steerContextHook,
  submitSteer,
  waitForFixtureFile,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP steering hooks", () => {
  for (const version of [1, 2]) {
    test(`v${version} refuses a blocked steer with its text-only reason`, async () => {
      const turn = await beginHookedSteering(
        version,
        'if (input.prompt.startsWith("steer payload")) { console.error(input.prompt + "\\nreason only"); process.exit(2); }',
      );
      const { peer, sessionId } = turn;
      const messageId = crypto.randomUUID();
      const text = "steer payload blocked";
      const blocked = await peer.request("_otherside/session_steer", {
        sessionId,
        messageId,
        prompt: [{ type: "text", text }],
      });
      expect(blocked.error).toMatchObject({ code: -32000, message: `${text}\nreason only` });
      expect(hookInputs(peer)).toContainEqual({
        hook_event_name: "UserPromptSubmit",
        prompt: text,
      });
      peer.child.send({ release: "round" });
      await settleSteering(turn, version);
      await peer.wait(() => modelRequests(peer).length === 2);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).not.toContain(text);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).not.toContain("reason only");
      expect(JSON.stringify(peer.records(sessionId))).not.toContain(text);
      expect(steerChanges(peer)).toEqual([]);
    });

    for (const prompt of ["steer-boundary", "steer-no-tool"]) {
      test(`v${version} attaches context to ${prompt} delivery and its durable record`, async () => {
        const turn = await beginHookedSteering(version, steerContextHook(), prompt);
        const { peer, sessionId } = turn;
        const text = "steer payload context";
        const messageId = await submitSteer(peer, sessionId, text);
        peer.child.send({ release: "round" });
        await settleSteering(turn, version);
        await peer.wait(() => modelRequests(peer).length === 2);
        const request = modelRequests(peer)[1];
        const body = JSON.stringify(request?.body);
        expect(body.split(`context for ${text}`)).toHaveLength(2);
        expect(body.indexOf(text)).toBeLessThan(body.indexOf(`context for ${text}`));
        const record = peer
          .records(sessionId)
          .find((record) => "uuid" in record && record.uuid === messageId);
        expect(record).toMatchObject({
          type: "user_message",
          content: text,
          modelContent: [
            expect.objectContaining({ text: expect.stringContaining(text) }),
            {
              type: "text",
              text: `<system-reminder>\nUserPromptSubmit hook additional context: context for ${text}\n</system-reminder>`,
              reminder_type: "prompt_submit_context",
            },
          ],
        });
        expect(body.includes("The user sent a new message while you were working")).toBe(
          prompt === "steer-boundary",
        );
        expect(steerChanges(peer)).toEqual([{ sessionId, messageId, status: "delivered" }]);
      });

      test(`v${version} discards expired permission approval before ${prompt} delivery`, async () => {
        const turn = await beginHookedSteering(
          version,
          `if (input.prompt.startsWith("steer payload")) {
const {existsSync} = await import("node:fs");
if (existsSync(process.env.HOME + "/workspace/deny-steers")) console.log(JSON.stringify({decision:"block",reason:"delivery denied"}));
}`,
          prompt,
        );
        const { peer, sessionId } = turn;
        const messageId = await submitSteer(peer, sessionId, "steer payload expired");
        writeFileSync(join(peer.cwd, "deny-steers"), "");
        await peer.result("session/set_mode", { sessionId, modeId: "default" });
        peer.child.send({ release: "round" });
        await settleSteering(turn, version);
        const expectedRequests = prompt === "steer-boundary" ? 2 : 1;
        await peer.wait(() => modelRequests(peer).length === expectedRequests);
        expect(steerChanges(peer)).toEqual([
          { sessionId, messageId, status: "discarded", reason: "delivery denied" },
        ]);
        expect(JSON.stringify(modelRequests(peer).map((request) => request.body))).not.toContain(
          "steer payload expired",
        );
        expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer payload expired");
        expect(
          hookInputs(peer).filter(
            (input) => isRecord(input) && input.prompt === "steer payload expired",
          ),
        ).toHaveLength(2);
      });
    }

    test(`v${version} retains an empty hook reason on a discarded steer`, async () => {
      const turn = await beginHookedSteering(
        version,
        'if (input.prompt.startsWith("steer payload") && (await import("node:fs")).existsSync(process.env.HOME + "/workspace/deny-steers")) console.log(JSON.stringify({decision:"block",reason:""}));',
        "steer-no-tool",
      );
      const { peer, sessionId } = turn;
      const messageId = await submitSteer(peer, sessionId, "steer payload empty reason");
      writeFileSync(join(peer.cwd, "deny-steers"), "");
      await peer.result("session/set_mode", { sessionId, modeId: "default" });
      peer.child.send({ release: "round" });
      await settleSteering(turn, version);
      expect(steerChanges(peer)).toEqual([
        { sessionId, messageId, status: "discarded", reason: "" },
      ]);
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer payload empty reason");
      expect(modelRequests(peer)).toHaveLength(1);
    });

    test(`v${version} rechecks changed hooks before publishing a held delivery`, async () => {
      const turn = await beginHookedSteering(version, steerContextHook());
      const { peer, sessionId } = turn;
      const messageId = await submitSteer(peer, sessionId, "steer held delivery alpha");
      peer.child.send({ release: "round" });
      await fixturePhase(peer, "delivery-write");
      installPromptHook(
        peer,
        'if (input.prompt.startsWith("steer")) console.log(JSON.stringify({decision:"block",reason:"hooks replaced"}));',
        3,
      );
      peer.child.send({ operation: "replace-prompt-hooks" });
      await fixturePhase(peer, "prompt-hooks-replaced");
      peer.child.send({ release: "delivery-write" });
      await settleSteering(turn, version);
      await peer.wait(() => modelRequests(peer).length === 2);
      expect(steerChanges(peer)).toEqual([
        { sessionId, messageId, status: "discarded", reason: "hooks replaced" },
      ]);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).not.toContain(
        "steer held delivery alpha",
      );
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer held delivery alpha");
    });

    test(`v${version} keeps concurrently screened steers in arrival order`, async () => {
      const turn = await beginHookedSteering(version, "");
      const { peer, sessionId } = turn;
      installPromptHook(peer, heldSteerHook(peer.root));
      const alphaId = crypto.randomUUID();
      let alphaAnswered = false;
      const alpha = peer
        .request("_otherside/session_steer", {
          sessionId,
          messageId: alphaId,
          prompt: [{ type: "text", text: "steer payload alpha" }],
        })
        .then((frame) => {
          alphaAnswered = true;
          return frame;
        });
      await waitForFixtureFile(peer, "hook-started");
      const betaId = await submitSteer(peer, sessionId, "steer payload beta");
      expect(alphaAnswered).toBe(false);
      writeFileSync(join(peer.cwd, "hook-release"), "");
      expect((await alpha).error).toBeUndefined();
      peer.child.send({ release: "round" });
      await settleSteering(turn, version);
      await peer.wait(() => modelRequests(peer).length === 2);
      const body = JSON.stringify(modelRequests(peer)[1]?.body);
      expect(body.indexOf("steer payload alpha")).toBeLessThan(body.indexOf("steer payload beta"));
      expect(body).toContain("context for steer payload alpha");
      expect(body).toContain("context for steer payload beta");
      expect(steerChanges(peer)).toEqual([
        { sessionId, messageId: alphaId, status: "delivered" },
        { sessionId, messageId: betaId, status: "delivered" },
      ]);
    });

    test(`v${version} ends the turn without waiting for a steer hook and discards its late answer`, async () => {
      const turn = await beginHookedSteering(version, "", "steer-no-tool");
      const { peer, sessionId } = turn;
      installPromptHook(peer, heldSteerHook(peer.root));
      const messageId = crypto.randomUUID();
      const accepted = peer.request("_otherside/session_steer", {
        sessionId,
        messageId,
        prompt: [{ type: "text", text: "steer payload alpha" }],
      });
      await waitForFixtureFile(peer, "hook-started");
      peer.child.send({ release: "round" });
      await settleSteering(turn, version);
      expect(steerChanges(peer)).toEqual([
        {
          sessionId,
          messageId,
          status: "discarded",
          reason: "The turn ended before prompt screening completed.",
        },
      ]);
      peer.frames.length = 0;
      const next = peer.prompt(sessionId, "hold");
      await peer.wait(() => modelRequests(peer).length === 2);
      writeFileSync(join(peer.cwd, "hook-release"), "");
      expect((await accepted).error).toMatchObject({
        code: -32600,
        message: expect.stringContaining("turn ended"),
      });
      await peer.result("session/cancel", { sessionId });
      await next;
      if (version === 2) await peer.idle(sessionId);
      expect(JSON.stringify(modelRequests(peer).map((request) => request.body))).not.toContain(
        "steer payload alpha",
      );
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer payload alpha");
    });
  }
});
