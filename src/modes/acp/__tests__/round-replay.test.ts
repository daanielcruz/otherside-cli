import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { activityTurn, modelRequests } from "./protocol-fixtures.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP round replay", () => {
  for (const version of [1, 2]) {
    for (const prompt of [
      "replay-tool-only",
      "replay-text-thinking",
      "replay-multiple",
      "replay-parallel",
      "replay-catalog",
    ]) {
      test(`v${version} preserves ${prompt} across a process resume`, async () => {
        const environment = { OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1" };
        const peer = new ProtocolPeer({}, environment);
        await peer.initialize(version);
        const sessionId = await peer.session();
        await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
        writeFileSync(join(peer.cwd, "boundary.txt"), "replay result");
        await activityTurn(peer, version, sessionId, prompt);
        const rounds = prompt === "replay-multiple" || prompt === "replay-catalog" ? 3 : 2;
        await peer.wait(
          () => peer.providerRequests.filter((request) => isRecord(request.body)).length === rounds,
        );
        const records = peer.records(sessionId);
        const replies = records.filter((record) => record.type === "assistant_message");
        expect(replies).toHaveLength(rounds);
        if (prompt !== "replay-tool-only" && prompt !== "replay-catalog") {
          expect(replies[0]).toMatchObject({
            content: "Round 1 commentary",
            thinking: "Round 1 thinking",
            thinkingSignature: "round-1-signature",
            textRuns: [{ text: "Round 1 commentary", phase: "commentary" }],
          });
          expect(records.indexOf(replies[0]!)).toBeLessThan(
            records.findIndex((record) => record.type === "tool_call"),
          );
        }
        if (prompt === "replay-catalog")
          expect(
            records.filter(
              (record) =>
                record.type === "attachment" &&
                isRecord(record.attachment) &&
                record.attachment.type === "availability_notice",
            ),
          ).toHaveLength(2);
        const path = readdirSync(peer.root, { recursive: true, encoding: "utf8" }).find((path) =>
          path.endsWith(`${sessionId}.jsonl`),
        );
        if (!path) throw new Error("Missing transcript");
        const checkpoint = readFileSync(join(peer.root, path), "utf8");
        await activityTurn(peer, version, sessionId, "hello");
        await peer.wait(
          () =>
            peer.providerRequests.filter((request) => isRecord(request.body)).length === rounds + 1,
        );
        const live = peer.providerRequests.filter((request) => isRecord(request.body)).at(-1);
        await peer.close(true);
        writeFileSync(join(peer.root, path), checkpoint);
        const loaded = new ProtocolPeer({}, environment, peer.root);
        await loaded.initialize(version);
        await loaded.result("session/load", { sessionId, cwd: loaded.cwd, mcpServers: [] });
        await activityTurn(loaded, version, sessionId, "hello");
        await loaded.wait(() => loaded.providerRequests.some((request) => isRecord(request.body)));
        const resumed = loaded.providerRequests.find((request) => isRecord(request.body));
        expect(resumed?.body).toEqual(live?.body);
        const messageShape = (value: unknown) => {
          if (!Array.isArray(value) || !value.every(isRecord))
            throw new Error("Missing captured messages");
          return value.map((message) => ({ role: message.role, content: message.content }));
        };
        expect(messageShape(resumed?.messages)).toEqual(messageShape(live?.messages));
      });
    }

    test(`v${version} replays signed thinking under its account after a process resume`, async () => {
      const thinkingOf = (request: Frame | undefined): Frame[] => {
        if (!Array.isArray(request?.messages)) throw new Error("Missing captured messages");
        return request.messages
          .filter(isRecord)
          .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
          .filter(isRecord)
          .filter((block) => block.type === "thinking");
      };
      const peer = new ProtocolPeer();
      await peer.initialize(version);
      const sessionId = await peer.session();
      await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
      await peer.result(
        version === 1 ? "session/set_model" : "session/set_config_option",
        version === 1
          ? { sessionId, modelId: "anthropic/acp-test-model" }
          : { sessionId, configId: "model", value: "anthropic/acp-test-model" },
      );
      writeFileSync(join(peer.cwd, "boundary.txt"), "replay result");
      await activityTurn(peer, version, sessionId, "replay-text-thinking");
      await peer.wait(() => modelRequests(peer).length === 2);
      const [signed] = thinkingOf(modelRequests(peer).at(-1));
      expect(signed?.producedAccount).toStartWith("api-key:");
      await peer.close(true);

      const loaded = new ProtocolPeer({}, {}, peer.root);
      await loaded.initialize(version);
      await loaded.result("session/load", { sessionId, cwd: loaded.cwd, mcpServers: [] });
      await activityTurn(loaded, version, sessionId, "hello");
      await loaded.wait(() => modelRequests(loaded).length > 0);
      expect(thinkingOf(modelRequests(loaded)[0])[0]?.producedAccount).toBe(
        signed?.producedAccount,
      );
    });
  }
});
