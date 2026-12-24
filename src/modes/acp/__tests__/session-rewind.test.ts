import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  activityTurn,
  beginSteering,
  fixturePhase,
  identifiedPrompt,
  modelRequests,
  rewindFixture,
  settleSteering,
  submitSteer,
} from "./protocol-fixtures.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP session rewind", () => {
  for (const version of [1, 2]) {
    for (const cut of [0, 1, 2])
      test(`v${version} rewinds before user message ${cut}`, async () => {
        const peer = new ProtocolPeer();
        const initialized = await peer.initialize(version);
        expect(
          version === 1 ? initialized.agentCapabilities : initialized.capabilities,
        ).toMatchObject({ _meta: { "otherside/sessionRewind": true } });
        const sessionId = await peer.session();
        const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        for (let index = 0; index < ids.length; index++)
          await identifiedPrompt(peer, version, sessionId, ids[index]!, `hello rewind ${index}`);
        expect(
          await peer.result("_otherside/session_rewind", { sessionId, messageId: ids[cut] }),
        ).toEqual({ messageId: ids[cut], prompt: [{ type: "text", text: `hello rewind ${cut}` }] });
        expect(
          peer
            .records(sessionId)
            .filter((record) => record.type === "user_message")
            .map((record) => record.uuid),
        ).toEqual(ids.slice(0, cut));
        const offset = peer.frames.length;
        await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
        expect(JSON.stringify(peer.frames.slice(offset))).not.toContain(`hello rewind ${cut}`);
        await activityTurn(peer, version, sessionId, "hello after rewind");
        await peer.wait(() =>
          modelRequests(peer).some((request) =>
            JSON.stringify(request.body).includes("hello after rewind"),
          ),
        );
        const next = JSON.stringify(modelRequests(peer).at(-1)?.body);
        for (let index = 0; index < ids.length; index++) {
          if (index < cut) expect(next).toContain(`hello rewind ${index}`);
          else expect(next).not.toContain(`hello rewind ${index}`);
        }
        expect(
          peer.updates().some((update) => update.sessionUpdate === "config_option_update"),
        ).toBe(true);
      });

    for (const phase of ["before", "after", "close", "tail", "partial"])
      test(`v${version} follows the ${phase} rewind commit outcome`, async () => {
        const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_REWIND_FIXTURE: "1" });
        await peer.initialize(version);
        const sessionId = await peer.session();
        const id = crypto.randomUUID();
        await identifiedPrompt(peer, version, sessionId, id, "hello committed anchor");
        const before = peer.records(sessionId);
        if (phase === "tail") await rewindFixture(peer, sessionId, "title");
        await rewindFixture(peer, sessionId, phase);
        const result = await peer.request("_otherside/session_rewind", {
          sessionId,
          messageId: id,
        });
        if (phase === "before" || phase === "partial") {
          expect(result.error).toMatchObject({ code: -32603 });
          expect(peer.records(sessionId)).toEqual(before);
          if (phase === "partial") expect(JSON.stringify(result.error)).toContain("reduced");
        } else {
          expect(result.error).toBeUndefined();
          expect(
            peer.records(sessionId).some((record) => "uuid" in record && record.uuid === id),
          ).toBe(false);
        }
        await rewindFixture(peer, sessionId, "none");
        if (phase === "partial") await rewindFixture(peer, sessionId, "restore-full");
        await activityTurn(peer, version, sessionId, "hello outcome check");
        await peer.wait(() =>
          modelRequests(peer).some((request) =>
            JSON.stringify(request.body).includes("hello outcome check"),
          ),
        );
        const next = JSON.stringify(modelRequests(peer).at(-1)?.body);
        if (phase === "before" || phase === "partial")
          expect(next).toContain("hello committed anchor");
        else expect(next).not.toContain("hello committed anchor");
      });

    test(`v${version} holds memory unchanged until truncation and rejects overlapping operations`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_REWIND_FIXTURE: "1" });
      await peer.initialize(version);
      const sessionId = await peer.session();
      const id = crypto.randomUUID();
      await identifiedPrompt(peer, version, sessionId, id, "hello held anchor");
      await rewindFixture(peer, sessionId, "hold");
      const rewinding = peer.request("_otherside/session_rewind", { sessionId, messageId: id });
      await fixturePhase(peer, "rewind-held");
      await rewindFixture(peer, sessionId, "snapshot");
      const snapshot = peer.providerRequests.find(
        (request) => request.operation === "rewind-snapshot",
      );
      expect(JSON.stringify(snapshot?.messages)).toContain("hello held anchor");
      expect(JSON.stringify(peer.records(sessionId))).toContain("hello held anchor");
      expect((await peer.prompt(sessionId, "hello forbidden overlap")).error).toMatchObject({
        code: -32600,
      });
      peer.child.send({ kind: "rewind-fixture", sessionId, action: "release" });
      expect((await rewinding).error).toBeUndefined();
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("hello held anchor");
    });

    test(`v${version} reports a stale injection log without failing a committed rewind`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_REWIND_FIXTURE: "1" });
      await peer.initialize(version);
      const sessionId = await peer.session();
      const first = crypto.randomUUID();
      const second = crypto.randomUUID();
      await identifiedPrompt(peer, version, sessionId, first, "hello injection retained");
      await identifiedPrompt(peer, version, sessionId, second, "hello injection cut");
      await rewindFixture(peer, sessionId, "injections");
      await rewindFixture(peer, sessionId, "injection-failure");
      expect(
        await peer.result("_otherside/session_rewind", { sessionId, messageId: second }),
      ).toMatchObject({ _meta: { "otherside/injectionLogCut": false } });
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("hello injection cut");
      await rewindFixture(peer, sessionId, "none");
      const paths = readdirSync(peer.root, { recursive: true, encoding: "utf8" });
      const transcript = paths.find((path) => path.endsWith(`${sessionId}.jsonl`));
      const injection = paths.find(
        (path) => path.includes(sessionId) && path.endsWith("system-injections.jsonl"),
      );
      if (!transcript || !injection) throw new Error("Missing injection fixture files");
      const checkpoint = readFileSync(join(peer.root, transcript));
      const staleLog = readFileSync(join(peer.root, injection));
      await activityTurn(peer, version, sessionId, "hello live injection");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello live injection"),
        ),
      );
      expect(JSON.stringify(modelRequests(peer).at(-1)?.body)).toContain(
        "surviving queued injection",
      );
      await peer.result("session/close", { sessionId });
      writeFileSync(join(peer.root, transcript), checkpoint);
      writeFileSync(join(peer.root, injection), staleLog);
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      await activityTurn(peer, version, sessionId, "hello loaded injection");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello loaded injection"),
        ),
      );
      expect(JSON.stringify(modelRequests(peer).at(-1)?.body)).not.toContain(
        "surviving queued injection",
      );
    });

    test(`v${version} rebuilds discovery across sessions and after rewind`, async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(version);
      const first = await peer.session();
      const anchor = crypto.randomUUID();
      await peer.result("session/set_mode", { sessionId: first, modeId: "yolo" });
      await identifiedPrompt(peer, version, first, anchor, "replay-discover");
      await peer.wait(() => modelRequests(peer).length === 2);
      const declarations = (request: Frame | undefined): string[] => {
        if (!isRecord(request?.body) || !Array.isArray(request.body.tools))
          throw new Error("Missing tools");
        return request.body.tools.flatMap((tool) =>
          isRecord(tool) && typeof tool.name === "string" ? [tool.name] : [],
        );
      };
      expect(declarations(modelRequests(peer)[1])).toContain("WebFetch");
      const second = await peer.session();
      await activityTurn(peer, version, second, "hello other session");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello other session"),
        ),
      );
      expect(declarations(modelRequests(peer).at(-1))).not.toContain("WebFetch");
      await activityTurn(peer, version, first, "hello discovered again");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello discovered again"),
        ),
      );
      expect(declarations(modelRequests(peer).at(-1))).toContain("WebFetch");
      await peer.result("_otherside/session_rewind", { sessionId: first, messageId: anchor });
      await activityTurn(peer, version, first, "hello no discovery");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello no discovery"),
        ),
      );
      expect(declarations(modelRequests(peer).at(-1))).not.toContain("WebFetch");
    });

    test(`v${version} cuts a tool-heavy turn and a compaction boundary for forks and resumes`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_REWIND_FIXTURE: "1" });
      await peer.initialize(version);
      const sessionId = await peer.session();
      const first = crypto.randomUUID();
      const anchor = crypto.randomUUID();
      await identifiedPrompt(peer, version, sessionId, first, "hello surviving history");
      writeFileSync(join(peer.cwd, "boundary.txt"), "heavy tool result");
      await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
      await identifiedPrompt(peer, version, sessionId, anchor, "replay-multiple");
      await rewindFixture(peer, sessionId, "compact");
      await peer.result("_otherside/session_rewind", { sessionId, messageId: anchor });
      expect(
        peer
          .records(sessionId)
          .some((record) => record.type === "tool_call" || record.type === "compaction_mark"),
      ).toBe(false);
      const fork = await peer.result("session/fork", { sessionId, cwd: peer.cwd, mcpServers: [] });
      await activityTurn(peer, version, String(fork.sessionId), "hello fork rewind");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello fork rewind"),
        ),
      );
      expect(JSON.stringify(modelRequests(peer).at(-1)?.body)).toContain("hello surviving history");
      expect(JSON.stringify(modelRequests(peer).at(-1)?.body)).not.toContain("replay-multiple");
      await peer.result("session/close", { sessionId });
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      await activityTurn(peer, version, sessionId, "hello resumed rewind");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello resumed rewind"),
        ),
      );
      expect(JSON.stringify(modelRequests(peer).at(-1)?.body)).not.toContain("replay-multiple");
    });

    test(`v${version} returns original rich content and refuses sidechain and meta anchors`, async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_REWIND_FIXTURE: "1" });
      await peer.initialize(version);
      const sessionId = await peer.session();
      const id = crypto.randomUUID();
      const prompt = [
        { type: "text", text: "hello rich content" },
        { type: "resource_link", name: "context", uri: "fixture:context", description: "details" },
        { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
      ];
      const start = peer.frames.length;
      await peer.request("session/prompt", {
        sessionId,
        prompt,
        _meta: { "otherside/messageId": id },
      });
      if (version === 2)
        await peer.wait(
          (frame) =>
            peer.frames.indexOf(frame) >= start &&
            frame.method === "session/update" &&
            isRecord(frame.params) &&
            isRecord(frame.params.update) &&
            frame.params.update.state === "idle",
        );
      for (const sidechain of [false, true]) {
        const messageId = crypto.randomUUID();
        await rewindFixture(peer, sessionId, "record", { messageId, sidechain });
        expect(
          (await peer.request("_otherside/session_rewind", { sessionId, messageId })).error,
        ).toMatchObject({ code: -32602 });
      }
      await peer.result("session/close", { sessionId });
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      expect(await peer.result("_otherside/session_rewind", { sessionId, messageId: id })).toEqual({
        messageId: id,
        prompt,
      });
      expect(peer.records(sessionId).filter((record) => record.type === "user_message")).toEqual(
        [],
      );
    });

    test(`v${version} rewinds a delivered steer across tool history`, async () => {
      const turn = await beginSteering(version);
      const { peer, sessionId } = turn;
      const id = await submitSteer(peer, sessionId, "steer payload rewind anchor");
      peer.child.send({ release: "round" });
      await settleSteering(turn, version);
      expect(await peer.result("_otherside/session_rewind", { sessionId, messageId: id })).toEqual({
        messageId: id,
        prompt: [{ type: "text", text: "steer payload rewind anchor" }],
      });
      expect(peer.records(sessionId).some((record) => record.type === "tool_result")).toBe(true);
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("steer payload rewind anchor");
      await activityTurn(peer, version, sessionId, "hello after steer rewind");
      await peer.wait(() => modelRequests(peer).length === 3);
      expect(JSON.stringify(modelRequests(peer)[2]?.body)).not.toContain(
        "steer payload rewind anchor",
      );
      expect(JSON.stringify(modelRequests(peer)[2]?.body)).toContain("boundary result");
    });

    test(`v${version} preserves the rewound request across a new process`, async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(version);
      const sessionId = await peer.session();
      await identifiedPrompt(
        peer,
        version,
        sessionId,
        crypto.randomUUID(),
        "hello process survivor",
      );
      const anchor = crypto.randomUUID();
      await identifiedPrompt(peer, version, sessionId, anchor, "hello process removed");
      await peer.result("_otherside/session_rewind", { sessionId, messageId: anchor });
      const path = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find((path) =>
        path.endsWith(`${sessionId}.jsonl`),
      );
      if (!path) throw new Error("Missing rewind transcript");
      const checkpoint = readFileSync(join(peer.root, path));
      await activityTurn(peer, version, sessionId, "hello process comparison");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello process comparison"),
        ),
      );
      const body = modelRequests(peer).at(-1)?.body;
      await peer.close(true);
      writeFileSync(join(peer.root, path), checkpoint);
      const loaded = new ProtocolPeer({}, {}, peer.root);
      await loaded.initialize(version);
      await loaded.result("session/load", { sessionId, cwd: loaded.cwd, mcpServers: [] });
      await activityTurn(loaded, version, sessionId, "hello process comparison");
      await loaded.wait(() => modelRequests(loaded).length === 1);
      expect(modelRequests(loaded)[0]?.body).toEqual(body);
    });

    test(`v${version} keeps the selected route on rewind and rejects non-user anchors`, async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(version);
      const sessionId = await peer.session();
      const first = crypto.randomUUID();
      const second = crypto.randomUUID();
      await identifiedPrompt(peer, version, sessionId, first, "hello old route");
      await peer.result("session/set_model", {
        sessionId,
        modelId: "anthropic/acp-test-reasoning",
      });
      await identifiedPrompt(peer, version, sessionId, second, "hello new route");
      for (const messageId of [
        crypto.randomUUID(),
        peer.records(sessionId).find((record) => record.type === "assistant_message")?.uuid,
      ])
        expect(
          (await peer.request("_otherside/session_rewind", { sessionId, messageId })).error,
        ).toMatchObject({ code: -32602 });
      const active = peer.prompt(sessionId, "hold");
      await peer.wait(() =>
        peer
          .updates()
          .some((update) => isRecord(update.content) && update.content.text === "Waiting"),
      );
      expect(
        (await peer.request("_otherside/session_rewind", { sessionId, messageId: first })).error,
      ).toMatchObject({ code: -32600 });
      const cancelledAt = peer.frames.length;
      await peer.result("session/cancel", { sessionId });
      await active;
      if (version === 2)
        await peer.wait(
          (frame) =>
            peer.frames.indexOf(frame) >= cancelledAt &&
            frame.method === "session/update" &&
            isRecord(frame.params) &&
            isRecord(frame.params.update) &&
            frame.params.update.state === "idle",
        );
      await peer.result("_otherside/session_rewind", { sessionId, messageId: first });
      await activityTurn(peer, version, sessionId, "hello restored route");
      await peer.wait(() =>
        modelRequests(peer).some((request) =>
          JSON.stringify(request.body).includes("hello restored route"),
        ),
      );
      expect(modelRequests(peer).at(-1)?.route).toBe("anthropic/acp-test-reasoning");
      expect(JSON.stringify(modelRequests(peer).at(-1)?.body)).not.toContain("hello new route");
    });
  }
});
