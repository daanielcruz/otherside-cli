import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import {
  INTERRUPT_MESSAGE,
  TOOL_RESULT_INTERRUPTED,
} from "@/engine/queue/runtime/interruption-text.ts";
import { SEND_NOW_RECHECK_MS } from "@/engine/queue/runtime/turn/send-now.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  beginSteering,
  modelRequests,
  recordedReplies,
  sendNow,
  settleSteering,
  steerChanges,
  submitSteer,
  waitForFixtureFile,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP send now", () => {
  // Longer than a send-now request's grace for a tool that cannot move.
  const PAST_GRACE_MS = SEND_NOW_RECHECK_MS * 4;

  for (const version of [1, 2])
    test(`v${version} advertises send now and refuses it while no turn runs`, async () => {
      const peer = new ProtocolPeer();
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({ _meta: { "otherside/sessionSendNow": true } });
      const sessionId = await peer.session();
      expect(
        (await peer.request("_otherside/session_send_now", { sessionId })).error,
      ).toMatchObject({ code: -32600 });
    });

  test("cuts a streaming reply at once, keeps what it said, and answers the steer", async () => {
    const turn = await beginSteering(2, "steer-send-now-stream");
    const { peer, sessionId } = turn;
    const id = await submitSteer(peer, sessionId, "steer payload sent now");
    await sendNow(peer, sessionId);
    expect((await settleSteering(turn, 2)).stopReason).toBe("end_turn");
    await peer.wait(() => modelRequests(peer).length === 2);
    const input = JSON.stringify(modelRequests(peer)[1]?.body);
    expect(input).toContain("Partial reply kept");
    expect(input).not.toContain("the end it never streamed");
    expect(input).toContain("steer payload sent now");
    expect(input).not.toContain(INTERRUPT_MESSAGE);
    expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "delivered" }]);
    expect(recordedReplies(peer, sessionId)).toEqual(["Partial reply kept", "Steering complete"]);
  });

  test("moves a running command to the background and delivers the steer at once", async () => {
    const turn = await beginSteering(2, "steer-foreground");
    const { peer, sessionId } = turn;
    peer.child.send({ release: "round" });
    await waitForFixtureFile(peer, "foreground-ready");
    const pid = Number(readFileSync(join(peer.cwd, "foreground-ready"), "utf8"));
    const id = await submitSteer(peer, sessionId, "steer payload beside the command");
    await sendNow(peer, sessionId);
    await peer.wait(() => modelRequests(peer).length === 2);
    const input = JSON.stringify(modelRequests(peer)[1]?.body);
    expect(input).toContain("steer payload beside the command");
    expect(input).toContain("Command running in background with ID: ");
    expect(input).not.toContain(TOOL_RESULT_INTERRUPTED);
    expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "delivered" }]);
    expect(() => process.kill(pid, 0)).not.toThrow();
    writeFileSync(join(peer.cwd, "foreground-release"), "release");
    expect((await settleSteering(turn, 2)).stopReason).toBe("end_turn");
  }, 15_000);

  test("gives a command that cannot move yet a short grace, then cuts the turn", async () => {
    const turn = await beginSteering(2, "steer-foreground", "yolo", {
      OTHERSIDE_DISABLE_BACKGROUND_TASKS: "1",
    });
    const { peer, sessionId } = turn;
    peer.child.send({ release: "round" });
    await waitForFixtureFile(peer, "foreground-ready");
    const id = await submitSteer(peer, sessionId, "steer payload after the cut");
    await sendNow(peer, sessionId);
    expect(modelRequests(peer)).toHaveLength(1);
    expect((await settleSteering(turn, 2)).stopReason).toBe("end_turn");
    await peer.wait(() => modelRequests(peer).length === 2);
    const input = JSON.stringify(modelRequests(peer)[1]?.body);
    expect(input).toContain(TOOL_RESULT_INTERRUPTED);
    expect(input).toContain("steer payload after the cut");
    expect(input).not.toContain(INTERRUPT_MESSAGE);
    // The cut command's row closes before the steer's round starts.
    const closed = peer
      .updates()
      .findIndex((update) => update.toolCallId === "steer-tool" && update.status === "cancelled");
    const answered = peer
      .updates()
      .findIndex(
        (update) => isRecord(update.content) && update.content.text === "Steering complete",
      );
    expect(closed).toBeGreaterThan(-1);
    expect(closed).toBeLessThan(answered);
    expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "delivered" }]);
  }, 15_000);

  test("waits while a permission prompt is open, then sends the steer", async () => {
    const turn = await beginSteering(2, "steer-foreground", "default");
    const { peer, sessionId } = turn;
    peer.child.send({ release: "round" });
    const permission = await peer.wait((frame) => frame.method === "session/request_permission");
    const id = await submitSteer(peer, sessionId, "steer payload after approval");
    await sendNow(peer, sessionId);
    await Bun.sleep(PAST_GRACE_MS);
    expect(modelRequests(peer)).toHaveLength(1);
    expect(steerChanges(peer)).toEqual([]);
    expect(existsSync(join(peer.cwd, "foreground-ready"))).toBe(false);
    peer.send({
      id: permission.id,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    await waitForFixtureFile(peer, "foreground-ready");
    expect((await settleSteering(turn, 2)).stopReason).toBe("end_turn");
    await peer.wait(() => modelRequests(peer).length === 2);
    expect(JSON.stringify(modelRequests(peer)[1]?.body)).toContain("steer payload after approval");
    expect(steerChanges(peer)).toEqual([{ sessionId, messageId: id, status: "delivered" }]);
  }, 15_000);

  test("lapses when nothing waits, leaving a later steer for the turn's own boundary", async () => {
    const turn = await beginSteering(2, "steer-no-tool");
    const { peer, sessionId } = turn;
    await sendNow(peer, sessionId);
    await Bun.sleep(PAST_GRACE_MS);
    await submitSteer(peer, sessionId, "steer payload after the lapse");
    await Bun.sleep(PAST_GRACE_MS);
    expect(modelRequests(peer)).toHaveLength(1);
    peer.child.send({ release: "round" });
    expect((await settleSteering(turn, 2)).stopReason).toBe("end_turn");
    expect(recordedReplies(peer, sessionId)).toEqual(["First reply complete", "Steering complete"]);
    expect((await peer.request("_otherside/session_send_now", { sessionId })).error).toMatchObject({
      code: -32600,
    });
  }, 15_000);
});
