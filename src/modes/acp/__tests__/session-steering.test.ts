import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  activityRows,
  activityTurn,
  beginSteering,
  fixturePhase,
  modelRequests,
  settleSteering,
  steerChanges,
  submitSteer,
  waitForFixtureFile,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP session steering", () => {
  for (const version of [1, 2]) {
    test(`v${version} advertises steering and refuses idle sessions`, async () => {
      const peer = new ProtocolPeer();
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({ _meta: { "otherside/sessionSteer": true } });
      const sessionId = await peer.session();
      expect(
        (
          await peer.request("_otherside/session_steer", {
            sessionId,
            messageId: crypto.randomUUID(),
            prompt: [{ type: "text", text: "steer payload idle" }],
          })
        ).error,
      ).toMatchObject({ code: -32600, message: expect.stringContaining("prompt") });
      expect(modelRequests(peer)).toEqual([]);
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer payload idle");
    });

    test(`v${version} accepts steering after generation ends while the lifecycle waits`, async () => {
      const turn = await beginSteering(version, "steer-lifecycle");
      const { peer, sessionId } = turn;
      peer.child.send({ release: "round" });
      await peer.wait(() =>
        peer
          .updates()
          .some(
            (update) => isRecord(update.content) && update.content.text === "First reply complete",
          ),
      );
      await submitSteer(peer, sessionId, "steer payload late lifecycle");
      await settleSteering(turn, version);
      await peer.wait(() => modelRequests(peer).length >= 2);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).toContain(
        "steer payload late lifecycle",
      );
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).not.toContain(
        "The user sent a new message while you were working",
      );
      expect(peer.records(sessionId)).toContainEqual(
        expect.objectContaining({ type: "user_message", content: "steer payload late lifecycle" }),
      );
    });

    test(`v${version} retains an accepted continuation when cancelled during publication`, async () => {
      const turn = await beginSteering(version, "steer-no-tool");
      const { peer, sessionId } = turn;
      const id = await submitSteer(peer, sessionId, "steer payload held publication");
      peer.child.send({ release: "round" });
      await fixturePhase(peer, "delivery-publication");
      await peer.result("session/cancel", { sessionId });
      peer.child.send({ release: "delivery-publication" });
      await settleSteering(turn, version);
      expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "delivered" }]);
      expect(peer.records(sessionId).some((record) => "uuid" in record && record.uuid === id)).toBe(
        true,
      );
      await activityTurn(peer, version, sessionId, "hello");
      await peer.wait(() => modelRequests(peer).length === 2);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).toContain(
        "steer payload held publication",
      );
    });

    test(`v${version} cancels a held atomic delivery without leaving a record`, async () => {
      const turn = await beginSteering(version);
      const { peer, sessionId } = turn;
      const id = await submitSteer(peer, sessionId, "steer held delivery alpha");
      peer.child.send({ release: "round" });
      await fixturePhase(peer, "delivery-write");
      await peer.result("session/cancel", { sessionId });
      peer.child.send({ release: "delivery-write" });
      await settleSteering(turn, version);
      expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "discarded" }]);
      expect(peer.records(sessionId).some((record) => "uuid" in record && record.uuid === id)).toBe(
        false,
      );
      await activityTurn(peer, version, sessionId, "hello");
      await peer.wait(() => modelRequests(peer).length === 2);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).not.toContain(
        "steer held delivery alpha",
      );
    });

    for (const provider of ["xai", "anthropic"])
      test(`v${version} keeps prompt media handling on ${provider} steering`, async () => {
        const peer = new ProtocolPeer();
        await peer.initialize(version);
        const sessionId = await peer.session();
        await peer.result("session/set_model", {
          sessionId,
          modelId: `${provider}/acp-test-model`,
        });
        await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
        writeFileSync(join(peer.cwd, "boundary.txt"), "media boundary");
        const response = peer.prompt(sessionId, "steer-boundary");
        await fixturePhase(peer, "round");
        const messageId = crypto.randomUUID();
        const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
        await peer.result("_otherside/session_steer", {
          sessionId,
          messageId,
          prompt: [
            { type: "text", text: "steer payload media" },
            image,
            { type: "resource", resource: { uri: "fixture:context", text: "embedded steer" } },
          ],
        });
        peer.child.send({ release: "round" });
        await settleSteering({ peer, sessionId, response }, version);
        await peer.wait(() => modelRequests(peer).length === 2);
        const body = JSON.stringify(modelRequests(peer)[1]?.body);
        expect(body).toContain(image.data);
        expect(body).toContain("embedded steer");
        expect(
          peer
            .records(sessionId)
            .find((record) => record.type === "user_message" && record.uuid === messageId),
        ).toMatchObject({
          inlineImages: [
            {
              type: "image",
              source: { type: "base64", media_type: image.mimeType, data: image.data },
            },
          ],
        });
        expect(peer.updates()).toContainEqual(
          expect.objectContaining({
            sessionUpdate: "user_message_chunk",
            content: image,
            ...(version === 2 ? { messageId } : {}),
          }),
        );
      });

    test(`v${version} asks the model nothing extra for a steer, even from a client that requests replies to it`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1" });
      const initialized = await peer.initialize(version, {
        _meta: { "otherside/quickReply": true },
      });
      expect(JSON.stringify(initialized)).not.toContain("quickReply");
      const sessionId = await peer.session();
      await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
      writeFileSync(join(peer.cwd, "boundary.txt"), "boundary result");
      const response = peer.prompt(sessionId, "steer-boundary");
      await fixturePhase(peer, "round");
      await submitSteer(peer, sessionId, "steer payload unanswered");
      await Bun.sleep(100);
      expect(modelRequests(peer)).toHaveLength(1);
      peer.child.send({ release: "round" });
      await settleSteering({ peer, sessionId, response }, version);
      await peer.wait(() => modelRequests(peer).length >= 2);
      expect(modelRequests(peer)).toHaveLength(2);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).toContain("steer payload unanswered");
    });

    test(`v${version} delivers two ordered messages after tool results and replays client IDs`, async () => {
      const turn = await beginSteering(version);
      const { peer, sessionId } = turn;
      const first = await submitSteer(peer, sessionId, "steer payload alpha");
      const second = await submitSteer(peer, sessionId, "steer payload beta");
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer payload");
      for (const messageId of [
        first,
        "invalid",
        peer.records(sessionId).find((record) => record.type === "user_message")?.uuid,
      ]) {
        expect(
          (
            await peer.request("_otherside/session_steer", {
              sessionId,
              messageId,
              prompt: [{ type: "text", text: "duplicate forbidden" }],
            })
          ).error,
        ).toMatchObject({ code: -32602 });
      }
      peer.child.send({ release: "round" });
      await settleSteering(turn, version);
      await peer.wait(() => modelRequests(peer).length === 2);
      const requests = modelRequests(peer);
      expect(JSON.stringify(requests[0]?.body)).not.toContain("steer payload");
      const input = JSON.stringify(isRecord(requests[1]?.body) ? requests[1]?.body.input : null);
      expect(input.indexOf("function_call_output")).toBeLessThan(
        input.indexOf("The user sent a new message"),
      );
      expect(input.indexOf("steer payload alpha")).toBeLessThan(
        input.indexOf("steer payload beta"),
      );
      expect(steerChanges(peer)).toEqual([
        { sessionId, messageId: first, status: "delivered" },
        { sessionId, messageId: second, status: "delivered" },
      ]);
      for (const [messageId, text] of [
        [first, "steer payload alpha"],
        [second, "steer payload beta"],
      ]) {
        const delivered = peer.frames.findIndex(
          (frame) =>
            frame.method === "_otherside/session_steer_changed" &&
            isRecord(frame.params) &&
            frame.params.messageId === messageId,
        );
        const chunk = peer.frames.findIndex(
          (frame) =>
            frame.method === "session/update" &&
            isRecord(frame.params) &&
            isRecord(frame.params.update) &&
            frame.params.update.sessionUpdate === "user_message_chunk" &&
            isRecord(frame.params.update.content) &&
            frame.params.update.content.text === text,
        );
        expect(chunk).toBeGreaterThanOrEqual(0);
        expect(chunk).toBeLessThan(delivered);
        if (version === 2)
          expect(peer.updates().find((update) => update.messageId === messageId)).toMatchObject({
            content: { text },
          });
        expect(peer.records(sessionId)).toContainEqual(
          expect.objectContaining({
            type: "user_message",
            uuid: messageId,
            content: text,
            modelContent: [
              expect.objectContaining({
                text: expect.stringContaining(
                  "The user sent a new message while you were working:",
                ),
              }),
            ],
          }),
        );
        expect(
          (await peer.request("_otherside/session_steer_cancel", { sessionId, messageId })).error,
        ).toMatchObject({ code: -32602 });
      }
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      if (version === 2)
        expect(peer.updates().filter((update) => update.messageId === first)).toHaveLength(2);
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("duplicate forbidden");
    });

    for (const prompt of ["steer-no-tool", "steer-auto"])
      test(`v${version} continues ${prompt} with plain user input`, async () => {
        const turn = await beginSteering(version, prompt);
        const { peer, sessionId } = turn;
        const id = await submitSteer(peer, sessionId, "steer payload continuation alpha");
        await submitSteer(peer, sessionId, "steer payload continuation beta");
        peer.child.send({ release: "round" });
        await settleSteering(turn, version);
        await peer.wait(() => modelRequests(peer).length === 2);
        const requests = modelRequests(peer);
        expect(JSON.stringify(requests[0]?.body)).not.toContain("steer payload");
        const input = JSON.stringify(requests[1]?.body);
        expect(input).toContain("steer payload continuation alpha");
        expect(input).toContain("steer payload continuation beta");
        expect(input).not.toContain("The user sent a new message while you were working");
        if (prompt === "steer-auto") expect(input).toContain("automatic fixture input");
        expect(steerChanges(peer).map((change) => change.status)).toEqual([
          "delivered",
          "delivered",
        ]);
        expect(
          peer
            .records(sessionId)
            .find((record) => record.type === "user_message" && record.uuid === id),
        ).toMatchObject({
          modelContent: [{ type: "text", text: "steer payload continuation alpha\n" }],
        });
      });

    test(`v${version} withdraws before delivery without recording input`, async () => {
      const turn = await beginSteering(version);
      const { peer, sessionId } = turn;
      const id = await submitSteer(peer, sessionId, "withdrawn hidden input");
      await peer.result("_otherside/session_steer_cancel", { sessionId, messageId: id });
      peer.child.send({ release: "round" });
      await settleSteering(turn, version);
      await peer.wait(() => modelRequests(peer).length === 2);
      expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "discarded" }]);
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("withdrawn hidden input");
      expect(JSON.stringify(modelRequests(peer))).not.toContain("withdrawn hidden input");
    });

    for (const withdraw of [false, true])
      test(`v${version} decides held delivery atomically with withdrawal ${withdraw}`, async () => {
        const turn = await beginSteering(version);
        const { peer, sessionId } = turn;
        const first = await submitSteer(peer, sessionId, "steer held delivery alpha");
        const second = await submitSteer(peer, sessionId, "steer payload held beta");
        peer.child.send({ release: "round" });
        await fixturePhase(peer, "delivery-write");
        expect(modelRequests(peer)).toHaveLength(1);
        if (withdraw)
          await peer.result("_otherside/session_steer_cancel", { sessionId, messageId: first });
        peer.child.send({ release: "delivery-write" });
        await settleSteering(turn, version);
        await peer.wait(() => modelRequests(peer).length === (withdraw ? 3 : 2));
        const records = peer.records(sessionId).filter((record) => record.type === "user_message");
        expect(records.some((record) => record.uuid === first)).toBe(!withdraw);
        expect(records.some((record) => record.uuid === second)).toBe(true);
        expect(JSON.stringify(modelRequests(peer).slice(1))).not.toContain(
          withdraw ? "steer held delivery alpha" : "impossible absent text",
        );
        if (withdraw) {
          expect(modelRequests(peer)).toHaveLength(3);
          expect(JSON.stringify(modelRequests(peer)[1]?.body)).not.toContain(
            "steer payload held beta",
          );
          expect(JSON.stringify(modelRequests(peer)[2]?.body)).toContain("steer payload held beta");
        }
        expect(steerChanges(peer)).toEqual([
          { sessionId, messageId: first, status: withdraw ? "discarded" : "delivered" },
          { sessionId, messageId: second, status: "delivered" },
        ]);
        expect(
          (await peer.request("_otherside/session_steer_cancel", { sessionId, messageId: second }))
            .error,
        ).toMatchObject({ code: -32602 });
      });

    for (const prompt of ["steer-boundary", "steer-no-tool"])
      test(`v${version} rolls back the entire ${prompt} batch on a partial write failure`, async () => {
        const turn = await beginSteering(version, prompt);
        const { peer, sessionId } = turn;
        const first = await submitSteer(peer, sessionId, "steer write failure alpha");
        const second = await submitSteer(peer, sessionId, "steer write failure beta");
        peer.child.send({ release: "round" });
        expect(JSON.stringify(await settleSteering(turn, version))).toContain(
          "Fixture batch persistence failure",
        );
        expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer write failure");
        expect(steerChanges(peer)).toEqual([
          { sessionId, messageId: first, status: "discarded" },
          { sessionId, messageId: second, status: "discarded" },
        ]);
        await activityTurn(peer, version, sessionId, "hello");
        await peer.wait(() => modelRequests(peer).length === 2);
        const live = modelRequests(peer)[1];
        expect(JSON.stringify(live?.body)).not.toContain("steer write failure");
        if (prompt === "steer-boundary")
          expect(JSON.stringify(live?.body)).toContain("boundary result");
        await peer.result("session/close", { sessionId });
        await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
        await activityTurn(peer, version, sessionId, "hello");
        await peer.wait(() => modelRequests(peer).length === 3);
        expect(JSON.stringify(modelRequests(peer)[2]?.body)).not.toContain("steer write failure");
        expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer write failure");
      });

    for (const ending of ["cancel", "close", "eof"])
      test(`v${version} discards pending steers on ${ending}`, async () => {
        const turn = await beginSteering(version);
        const { peer, sessionId } = turn;
        const id = await submitSteer(peer, sessionId, "discarded hidden input");
        if (ending === "eof") {
          peer.child.stdin.end();
          await peer.child.exited;
          await peer.reading;
        } else if (ending === "close") await peer.result("session/close", { sessionId });
        else {
          await peer.result("session/cancel", { sessionId });
          await settleSteering(turn, version);
        }
        expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "discarded" }]);
        expect(JSON.stringify(peer.records(sessionId))).not.toContain("discarded hidden input");
        if (ending === "cancel") {
          await activityTurn(peer, version, sessionId, "hello");
          await peer.wait(() => modelRequests(peer).length === 2);
          expect(JSON.stringify(modelRequests(peer)[1]?.body)).not.toContain(
            "discarded hidden input",
          );
        }
      });

    test(`v${version} leaves a foreground tool running until its own completion`, async () => {
      const turn = await beginSteering(version, "steer-foreground");
      const { peer, sessionId } = turn;
      peer.child.send({ release: "round" });
      await waitForFixtureFile(peer, "foreground-ready");
      await submitSteer(peer, sessionId, "steer payload foreground");
      const activity = await peer.result("_otherside/session_activity", { sessionId });
      expect(
        activityRows(activity, "tasks").filter((task) => task.status === "running"),
      ).toMatchObject([{ kind: "shell", parentToolCallId: "steer-tool", status: "running" }]);
      const pid = Number(readFileSync(join(peer.cwd, "foreground-ready"), "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(modelRequests(peer)).toHaveLength(1);
      expect(steerChanges(peer)).toEqual([]);
      writeFileSync(join(peer.cwd, "foreground-release"), "release");
      await settleSteering(turn, version);
      await peer.wait(() => modelRequests(peer).length === 2);
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).toContain("foreground done");
      expect(JSON.stringify(modelRequests(peer)[1]?.body)).toContain("steer payload foreground");
      expect(peer.updates().some((update) => JSON.stringify(update).includes("backgrounded"))).toBe(
        false,
      );
    });

    for (const steered of [false, true])
      test(`v${version} builds identical requests across a process resume with steering ${steered}`, async () => {
        const turn = await beginSteering(version);
        const { peer, sessionId } = turn;
        if (steered) await submitSteer(peer, sessionId, "steer payload resumed");
        peer.child.send({ release: "round" });
        await settleSteering(turn, version);
        const path = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find((path) =>
          path.endsWith(`${sessionId}.jsonl`),
        );
        if (!path) throw new Error("Missing transcript");
        const checkpoint = readFileSync(join(peer.root, path), "utf8");
        await activityTurn(peer, version, sessionId, "hello");
        await peer.wait(() => modelRequests(peer).length === 3);
        const uninterrupted = modelRequests(peer)[2]?.body;
        await peer.close(true);
        writeFileSync(join(peer.root, path), checkpoint);
        const resumed = new ProtocolPeer(
          {},
          { OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1" },
          peer.root,
        );
        await resumed.initialize(version);
        await resumed.result("session/load", { sessionId, cwd: resumed.cwd, mcpServers: [] });
        await activityTurn(resumed, version, sessionId, "hello");
        await resumed.wait(() => modelRequests(resumed).length === 1);
        expect(modelRequests(resumed)[0]?.body).toEqual(uninterrupted);
      });
  }
});
