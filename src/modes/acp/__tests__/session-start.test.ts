import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

function optionValue(response: Frame, id: string): unknown {
  const options = Array.isArray(response.configOptions) ? response.configOptions : [];
  const option = options.find(
    (entry): entry is Frame => isRecord(entry) && (entry.configId ?? entry.id) === id,
  );
  return option?.currentValue;
}

async function newSession(
  peer: ProtocolPeer,
  meta?: Frame,
): Promise<{ sessionId: string; response: Frame }> {
  const response = await peer.result("session/new", {
    cwd: peer.cwd,
    mcpServers: [],
    ...(meta ? { _meta: meta } : {}),
  });
  if (typeof response.sessionId !== "string") throw new Error("Missing session id");
  return { sessionId: response.sessionId, response };
}

describe("ACP session start mode", () => {
  for (const version of [1, 2]) {
    test(`v${version} starts a new session in the saved permission mode and runs in it`, async () => {
      const peer = new ProtocolPeer({ defaultMode: "accept-edits" });
      await peer.initialize(version);
      const { sessionId, response } = await newSession(peer);
      expect(optionValue(response, "mode")).toBe("accept-edits");
      if (version === 1)
        expect(isRecord(response.modes) && response.modes.currentModeId).toBe("accept-edits");
      expect(peer.metadata(sessionId).permissionMode).toBe("accept-edits");
      await peer.prompt(sessionId, "write-saved-mode");
      if (version === 2) await peer.idle(sessionId);
      expect(peer.frames.some((frame) => frame.method === "session/request_permission")).toBe(
        false,
      );
      expect(existsSync(join(peer.cwd, "write-saved-mode.txt"))).toBe(true);
    });

    test(`v${version} lets a mode the client names win over the saved one`, async () => {
      const peer = new ProtocolPeer({ defaultMode: "accept-edits" });
      await peer.initialize(version);
      const { sessionId } = await newSession(peer);
      await peer.result("session/set_mode", { sessionId, modeId: "default" });
      expect(peer.metadata(sessionId).permissionMode).toBe("default");
      const prompting = peer.prompt(sessionId, "write-named-mode");
      const permission = await peer.wait((frame) => frame.method === "session/request_permission");
      peer.send({ id: permission.id, result: { outcome: { outcome: "cancelled" } } });
      await prompting;
      expect(existsSync(join(peer.cwd, "write-named-mode.txt"))).toBe(false);
    });

    test(`v${version} resumes a session in its recorded mode after the saved mode changed`, async () => {
      const peer = new ProtocolPeer({ defaultMode: "default" });
      await peer.initialize(version);
      const { sessionId } = await newSession(peer);
      await peer.result("session/close", { sessionId });
      peer.configure({ defaultMode: "yolo" });
      const resumed = await peer.result("session/resume", { sessionId, cwd: peer.cwd });
      expect(optionValue(resumed, "mode")).toBe("default");
      const fresh = await newSession(peer);
      expect(optionValue(fresh.response, "mode")).toBe("yolo");
    });
  }
});

const DEFAULT_ROUTE = "xai/acp-test-model";
const OTHER_ROUTE = "codex/acp-test-reasoning";

/** A connection whose default is xAI, with an older build's backup keys still saved. */
async function quotaPeer(version: number): Promise<ProtocolPeer> {
  const peer = new ProtocolPeer(
    { fallbackProvider: "codex", fallbackModel: "acp-test-reasoning" },
    { OTHERSIDE_ACP_QUOTA_FIXTURE: "1" },
  );
  await peer.initialize(version);
  return peer;
}

async function signInOther(peer: ProtocolPeer): Promise<void> {
  peer.child.send("route-sign-in");
  await peer.wait((frame) => frame.method === "_otherside/catalog_changed");
}

async function observeQuota(
  peer: ProtocolPeer,
  provider: string,
  exhausted: boolean,
): Promise<void> {
  const before = peer.providerRequests.length;
  peer.child.send({ kind: "quota-fixture", provider, exhausted });
  await peer.wait(() =>
    peer.providerRequests
      .slice(before)
      .some((request) => request.operation === `quota-${provider}`),
  );
}

function startRoute(response: Frame): unknown {
  return isRecord(response._meta) ? response._meta["otherside/startRoute"] : undefined;
}

describe("ACP session start route", () => {
  for (const version of [1, 2]) {
    test(`v${version} starts a new session on the default route even while its quota is out`, async () => {
      const peer = await quotaPeer(version);
      await signInOther(peer);
      await observeQuota(peer, "xai", true);
      const { response } = await newSession(peer);
      expect(optionValue(response, "model")).toBe(DEFAULT_ROUTE);
      expect(startRoute(response)).toBeUndefined();
    });

    test(`v${version} starts on the model the client names`, async () => {
      const peer = await quotaPeer(version);
      await signInOther(peer);
      const { response } = await newSession(peer, { "otherside/model": OTHER_ROUTE });
      expect(optionValue(response, "model")).toBe(OTHER_ROUTE);
    });

    test(`v${version} refuses a named model whose provider is signed out`, async () => {
      const peer = await quotaPeer(version);
      const reply = await peer.request("session/new", {
        cwd: peer.cwd,
        mcpServers: [],
        _meta: { "otherside/model": OTHER_ROUTE },
      });
      expect(isRecord(reply.error) && reply.error.code).toBe(-32602);
    });
  }
});
