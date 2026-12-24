import { afterEach, describe, expect, test } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP client message identity", () => {
  for (const version of [1, 2]) {
    test(`v${version} persists client UUIDs, rejects reuse and replays their identity`, async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(version);
      const sessionId = await peer.session();
      const messageId = crypto.randomUUID();
      const response = await peer.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "hello" }],
        _meta: { "otherside/messageId": messageId },
      });
      expect(response.error).toBeUndefined();
      if (version === 2) await peer.idle(sessionId);
      await peer.wait(() => peer.providerRequests.length === 1);
      expect(peer.records(sessionId)).toContainEqual(
        expect.objectContaining({
          type: "user_message",
          uuid: messageId,
          content: "hello",
        }),
      );
      expect(peer.providerRequests).toHaveLength(1);
      expect(JSON.stringify(peer.providerRequests[0]?.body)).toContain("hello");
      for (const id of [messageId, "not-a-uuid"]) {
        const rejected = await peer.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "must not reach model" }],
          _meta: { "otherside/messageId": id },
        });
        expect(rejected.error).toMatchObject({ code: -32602 });
      }
      expect(peer.providerRequests).toHaveLength(1);
      expect(JSON.stringify(peer.records(sessionId))).not.toContain("must not reach model");
      await peer.result("session/load", { sessionId, cwd: peer.cwd, mcpServers: [] });
      expect(peer.updates()).toContainEqual(
        expect.objectContaining({
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "hello" },
          ...(version === 2 ? { messageId } : {}),
        }),
      );
    });
  }
});
