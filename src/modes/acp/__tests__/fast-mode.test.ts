import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const FAST_ROUTE = "codex/gpt-6.1-sol";
const SLOW_ROUTES = ["xai/acp-test-model", "codex/acp-test-model"];

function records(value: unknown): Frame[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function option(options: unknown, id: string): Frame | undefined {
  return records(options).find((entry) => (entry.configId ?? entry.id) === id);
}

function modelMeta(options: unknown, route: string): Frame | undefined {
  const model = records(option(options, "model")?.options)
    .flatMap((group) => records(group.options))
    .find((entry) => entry.value === route);
  return isRecord(model?._meta) && isRecord(model._meta["otherside/model"])
    ? model._meta["otherside/model"]
    : undefined;
}

function catalogMeta(catalog: Frame, route: string): Frame | undefined {
  return modelMeta([{ id: "model", options: catalog.models }], route);
}

async function fastPeer(config: Frame = {}): Promise<ProtocolPeer> {
  const peer = new ProtocolPeer(config);
  await peer.initialize(2);
  peer.child.send("route-sign-in");
  await peer.wait((frame) => frame.method === "_otherside/catalog_changed");
  return peer;
}

async function openSession(peer: ProtocolPeer, route: string): Promise<Frame> {
  return peer.result("session/new", {
    cwd: peer.cwd,
    mcpServers: [],
    _meta: { "otherside/model": route },
  });
}

function sessionId(response: Frame): string {
  if (typeof response.sessionId !== "string") throw new Error("Missing session id");
  return response.sessionId;
}

function savedFastMode(peer: ProtocolPeer): unknown {
  const saved: unknown = JSON.parse(readFileSync(join(peer.root, "config/settings.json"), "utf8"));
  return isRecord(saved) ? saved.fastModeByProvider : undefined;
}

function setFastMode(peer: ProtocolPeer, id: string, value: boolean): Promise<Frame> {
  return peer.request("session/set_config_option", {
    sessionId: id,
    configId: "fastMode",
    type: "boolean",
    value,
  });
}

function sessionUpdate(frame: Frame): Frame | undefined {
  return frame.method === "session/update" &&
    isRecord(frame.params) &&
    isRecord(frame.params.update)
    ? frame.params.update
    : undefined;
}

/** The body of the first request on a route sent after `from`. */
async function requestBody(peer: ProtocolPeer, from: number, route: string): Promise<Frame> {
  await peer.wait(() =>
    peer.providerRequests.slice(from).some((request) => request.route === route),
  );
  const body = peer.providerRequests.slice(from).find((request) => request.route === route)?.body;
  if (!isRecord(body)) throw new Error("Missing request body");
  return body;
}

async function turnBody(peer: ProtocolPeer, id: string, prompt: string): Promise<Frame> {
  const from = peer.providerRequests.length;
  await peer.prompt(id, prompt);
  await peer.idle(id);
  return requestBody(peer, from, FAST_ROUTE);
}

/** The first frame after `from` that matches. */
function frameAfter(peer: ProtocolPeer, from: number, matches: (frame: Frame) => boolean) {
  return peer.wait((frame) => peer.frames.indexOf(frame) >= from && matches(frame));
}

describe("ACP fast mode", () => {
  test.each([
    true,
    false,
  ])("says in the catalog which models can run fast, starting from the saved %p", async (saved) => {
    const peer = await fastPeer({ fastModeByProvider: { codex: saved } });
    const catalog = await peer.result("_otherside/catalog");
    expect(catalogMeta(catalog, FAST_ROUTE)).toMatchObject({ fastMode: saved });
    for (const route of SLOW_ROUTES)
      expect(catalogMeta(catalog, route)).not.toHaveProperty("fastMode");
  });

  test("is not an agent setting: a session changes it, the settings refuse it", async () => {
    const peer = await fastPeer();
    const reply = await peer.request("_otherside/settings_update", {
      id: "fastMode.codex",
      value: true,
    });
    expect(reply.error).toMatchObject({ code: -32602, data: { setting: "fastMode.codex" } });
    expect(savedFastMode(peer)).toBeUndefined();
  });

  test.each([
    true,
    false,
  ])("offers a session on a model that can run fast its fast mode, as saved %p", async (saved) => {
    const peer = await fastPeer({ fastModeByProvider: { codex: saved } });
    const created = await openSession(peer, FAST_ROUTE);
    expect(option(created.configOptions, "fastMode")).toEqual({
      configId: "fastMode",
      name: "Fast mode",
      type: "boolean",
      currentValue: saved,
    });
    expect(modelMeta(created.configOptions, FAST_ROUTE)).toMatchObject({ fastMode: saved });
  });

  test("switches fast mode on, saves it for the provider, and asks for the priority tier", async () => {
    const peer = await fastPeer();
    const id = sessionId(await openSession(peer, FAST_ROUTE));
    expect((await turnBody(peer, id, "hello")).service_tier).toBeUndefined();
    const from = peer.frames.length;
    const reply = await setFastMode(peer, id, true);
    const options = isRecord(reply.result) ? reply.result.configOptions : undefined;
    expect(option(options, "fastMode")).toMatchObject({ currentValue: true });
    expect(modelMeta(options, FAST_ROUTE)).toMatchObject({ fastMode: true });
    expect(savedFastMode(peer)).toEqual({ codex: true });
    expect(peer.metadata(id).fastMode).toBe(true);
    const changed = await frameAfter(
      peer,
      from,
      (frame) => frame.method === "_otherside/catalog_changed",
    );
    expect(isRecord(changed.params) && catalogMeta(changed.params, FAST_ROUTE)).toMatchObject({
      fastMode: true,
    });
    expect((await turnBody(peer, id, "hello again")).service_tier).toBe("priority");
  });

  test.each(
    SLOW_ROUTES,
  )("leaves fast mode out of a session on %s and refuses to set it", async (route) => {
    const peer = await fastPeer();
    const created = await openSession(peer, route);
    expect(option(created.configOptions, "fastMode")).toBeUndefined();
    expect(modelMeta(created.configOptions, route)).not.toHaveProperty("fastMode");
    const reply = await setFastMode(peer, sessionId(created), true);
    expect(reply.error).toEqual({
      code: -32602,
      message: `Fast mode is not available for ${route}.`,
    });
    expect(savedFastMode(peer)).toBeUndefined();
  });
});
