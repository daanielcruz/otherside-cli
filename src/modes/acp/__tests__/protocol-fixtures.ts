import { expect } from "bun:test";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import "@/engine/providers/bootstrap.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { type Frame, ProtocolPeer } from "./protocol-peer.ts";

export function configOptions(result: Frame): Frame[] {
  if (!Array.isArray(result.configOptions) || !result.configOptions.every(isRecord))
    throw new Error("Missing session options");
  return result.configOptions;
}

export function configOption(result: Frame, id: string): Frame {
  const option = configOptions(result).find((option) => (option.configId ?? option.id) === id);
  if (!option) throw new Error(`Missing ${id} option`);
  return option;
}

export function modelGroups(result: Frame): Frame[] {
  const groups = Array.isArray(result.models)
    ? result.models
    : configOption(result, "model").options;
  if (
    !Array.isArray(groups) ||
    !groups.every((group) => isRecord(group) && Array.isArray(group.options))
  )
    throw new Error("Missing provider groups");
  return groups;
}

export function providerGroup(result: Frame, id: string): Frame {
  const group = modelGroups(result).find((group) => (group.groupId ?? group.group) === id);
  if (!group) throw new Error(`Missing ${id} provider group`);
  return group;
}

export function signInMethodsOf(result: Frame, id: string): unknown {
  const meta = providerGroup(result, id)._meta;
  return isRecord(meta) && isRecord(meta["otherside/provider"])
    ? meta["otherside/provider"].signInMethods
    : undefined;
}

export function providerStatus(result: Frame, id: string): unknown {
  const meta = providerGroup(result, id)._meta;
  return isRecord(meta) && isRecord(meta["otherside/provider"])
    ? meta["otherside/provider"].authStatus
    : undefined;
}

export function modelOptions(result: Frame): Frame[] {
  return modelGroups(result).flatMap((group) => {
    if (!Array.isArray(group.options) || !group.options.every(isRecord))
      throw new Error("Invalid model options");
    return group.options;
  });
}

export function modelOption(result: Frame, id: string): Frame {
  const option = modelOptions(result).find((option) => option.value === id);
  if (!option) throw new Error(`Missing ${id} model option`);
  return option;
}

export async function capturePrompt(peer: ProtocolPeer, sessionId: string): Promise<Frame> {
  const before = peer.providerRequests.length;
  expect(await peer.prompt(sessionId, "hello")).not.toHaveProperty("error");
  await peer.wait(() =>
    peer.providerRequests.slice(before).some((request) => isRecord(request.harness)),
  );
  const request = peer.providerRequests
    .slice(before)
    .findLast((request) => isRecord(request.harness));
  if (!request) throw new Error("Missing composed request");
  return request;
}

export async function expectContext(
  peer: ProtocolPeer,
  sessionId: string,
  context: string,
): Promise<void> {
  const request = await capturePrompt(peer, sessionId);
  if (!isRecord(request.harness)) throw new Error("Missing composed harness");
  const harness = request.harness;
  expect(harness.layers).toContainEqual({ name: "client-context", body: context });
  expect(harness.systemBlocks).toContainEqual({
    text: context,
    phase: "dynamic",
    bundleKey: "client-context",
  });
  expect(String(harness.combined).split(context)).toHaveLength(2);
  expect(JSON.stringify(harness.userPrepend)).not.toContain(context);
  expect(JSON.stringify(request.messages)).not.toContain(context);
}

export function activityRows(snapshot: Frame, key: string): Frame[] {
  const rows = snapshot[key];
  if (!Array.isArray(rows) || !rows.every(isRecord))
    throw new Error(`Missing activity ${key}: ${JSON.stringify(snapshot)}`);
  return rows;
}

export function activitySnapshots(peer: ProtocolPeer): Frame[] {
  return peer.frames.flatMap((frame) =>
    frame.method === "_otherside/session_activity_changed" && isRecord(frame.params)
      ? [frame.params]
      : [],
  );
}

export async function waitForActivity(
  peer: ProtocolPeer,
  key: string,
  matches: (entry: Frame) => boolean,
): Promise<Frame> {
  const frame = await peer.wait(
    (frame) =>
      frame.method === "_otherside/session_activity_changed" &&
      isRecord(frame.params) &&
      activityRows(frame.params, key).some(matches),
  );
  if (!isRecord(frame.params)) throw new Error("Missing activity snapshot");
  const row = activityRows(frame.params, key).find(matches);
  if (!row) throw new Error("Missing activity entry");
  return row;
}

export async function activityTurn(
  peer: ProtocolPeer,
  version: number,
  sessionId: string,
  prompt: string,
): Promise<void> {
  const start = peer.frames.length;
  const response = await peer.prompt(sessionId, prompt);
  expect(response.error).toBeUndefined();
  if (version === 2)
    await peer.wait(
      (frame) =>
        peer.frames.indexOf(frame) >= start &&
        frame.method === "session/update" &&
        isRecord(frame.params) &&
        frame.params.sessionId === sessionId &&
        isRecord(frame.params.update) &&
        frame.params.update.sessionUpdate === "state_update" &&
        frame.params.update.state === "idle",
    );
}

export async function openActivityPeer(
  version: number,
): Promise<{ peer: ProtocolPeer; sessionId: string }> {
  const peer = new ProtocolPeer(
    { enableWorkflows: true },
    { OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1" },
  );
  await peer.initialize(version);
  const sessionId = await peer.session();
  await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
  return { peer, sessionId };
}

export function initializeActivityRepo(peer: ProtocolPeer): void {
  for (const args of [
    ["init"],
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Fixture",
    ],
  ])
    expect(Bun.spawnSync(["git", ...args], { cwd: peer.cwd }).exitCode).toBe(0);
}

export async function rewindFixture(
  peer: ProtocolPeer,
  sessionId: string,
  action: string,
  extra: Frame = {},
): Promise<void> {
  const before = peer.providerRequests.length;
  peer.child.send({ kind: "rewind-fixture", sessionId, action, ...extra });
  await peer.wait(() =>
    peer.providerRequests.slice(before).some((request) => request.operation === `rewind-${action}`),
  );
}

export async function identifiedPrompt(
  peer: ProtocolPeer,
  version: number,
  sessionId: string,
  messageId: string,
  text: string,
): Promise<void> {
  const start = peer.frames.length;
  expect(
    (
      await peer.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
        _meta: { "otherside/messageId": messageId },
      })
    ).error,
  ).toBeUndefined();
  if (version === 2)
    await peer.wait(
      (frame) =>
        peer.frames.indexOf(frame) >= start &&
        frame.method === "session/update" &&
        isRecord(frame.params) &&
        isRecord(frame.params.update) &&
        frame.params.update.state === "idle",
    );
}

export function modelRequests(peer: ProtocolPeer): Frame[] {
  return peer.providerRequests.filter((request) => isRecord(request.body));
}

export async function fixturePhase(peer: ProtocolPeer, operation: string): Promise<void> {
  await peer.wait(() => peer.providerRequests.some((request) => request.operation === operation));
}

export function steerChanges(peer: ProtocolPeer): Frame[] {
  return peer.frames.flatMap((frame) =>
    frame.method === "_otherside/session_steer_changed" && isRecord(frame.params)
      ? [frame.params]
      : [],
  );
}

export async function beginSteering(
  version: number,
  prompt = "steer-boundary",
  modeId = "yolo",
  extraEnv: Record<string, string | undefined> = {},
) {
  const peer = new ProtocolPeer({}, { OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1", ...extraEnv });
  await peer.initialize(version);
  const sessionId = await peer.session();
  await peer.result("session/set_mode", { sessionId, modeId });
  writeFileSync(join(peer.cwd, "boundary.txt"), "boundary result");
  const response = peer.prompt(sessionId, prompt);
  await fixturePhase(peer, "round");
  return { peer, sessionId, response };
}

export async function submitSteer(
  peer: ProtocolPeer,
  sessionId: string,
  text: string,
  messageId: string = crypto.randomUUID(),
): Promise<string> {
  expect(
    await peer.result("_otherside/session_steer", {
      sessionId,
      messageId,
      prompt: [{ type: "text", text }],
    }),
  ).toEqual({});
  return messageId;
}

export async function settleSteering(
  turn: Awaited<ReturnType<typeof beginSteering>>,
  version: number,
): Promise<Frame> {
  const response = await turn.response;
  if (version === 2) return turn.peer.idle(turn.sessionId);
  return response;
}

export async function waitForFixtureFile(peer: ProtocolPeer, name: string): Promise<void> {
  const path = join(peer.cwd, name);
  if (existsSync(path)) return;
  await new Promise<void>((resolveFile, reject) => {
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`Missing ${name}`));
    }, 4000);
    const watcher = watch(peer.cwd, () => {
      if (!existsSync(path)) return;
      clearTimeout(timer);
      watcher.close();
      resolveFile();
    });
  });
}

export async function sendNow(peer: ProtocolPeer, sessionId: string): Promise<void> {
  expect(await peer.result("_otherside/session_send_now", { sessionId })).toEqual({});
}

export function recordedReplies(peer: ProtocolPeer, sessionId: string): unknown[] {
  return peer
    .records(sessionId)
    .filter((record) => record.type === "assistant_message")
    .map((record) => record.content);
}

export function installPromptHook(peer: ProtocolPeer, body: string, timeout = 2): void {
  const path = join(peer.root, "prompt-hook.ts");
  writeFileSync(
    path,
    `import { appendFileSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(${JSON.stringify(join(peer.root, "hook-inputs.jsonl"))}, JSON.stringify(input) + "\\n");
${body}`,
  );
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  peer.configure({
    hooks: {
      UserPromptSubmit: [{ command: `${quote(process.execPath)} ${quote(path)}`, timeout }],
    },
  });
}

export function hookInputs(peer: ProtocolPeer): unknown[] {
  return readFileSync(join(peer.root, "hook-inputs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

export function hookNotifications(peer: ProtocolPeer, method: string): Frame[] {
  return peer.frames.flatMap((frame) =>
    frame.method === method && isRecord(frame.params) ? [frame.params] : [],
  );
}

export async function hookedPrompt(
  peer: ProtocolPeer,
  version: number,
  sessionId: string,
  text: string,
) {
  const count = modelRequests(peer).length;
  const response = await peer.prompt(sessionId, text);
  expect(response.error).toBeUndefined();
  if (version === 2) await peer.idle(sessionId);
  await peer.wait(() => modelRequests(peer).length > count);
  return response;
}

export const contextHookOutput =
  'console.log(JSON.stringify({additionalContext:"fixture context"}));';

export async function beginHookedSteering(
  version: number,
  body: string,
  prompt = "steer-boundary",
) {
  const peer = new ProtocolPeer(
    {},
    {
      OTHERSIDE_ACP_PROMPT_HOOK_FIXTURE: "1",
      OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1",
    },
  );
  installPromptHook(peer, body, 4);
  await peer.initialize(version);
  const sessionId = await peer.session();
  await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
  writeFileSync(join(peer.cwd, "boundary.txt"), "boundary result");
  const response = peer.prompt(sessionId, prompt);
  await fixturePhase(peer, "round");
  return { peer, sessionId, response };
}

export function steerContextHook(): string {
  return 'if (input.prompt.startsWith("steer payload")) console.log(JSON.stringify({additionalContext:"context for " + input.prompt}));';
}

export function heldSteerHook(peerRoot: string): string {
  return `if (input.prompt.includes("alpha")) {
const {existsSync,writeFileSync} = await import("node:fs");
writeFileSync(${JSON.stringify(join(peerRoot, "workspace/hook-started"))}, "");
while (!existsSync(${JSON.stringify(join(peerRoot, "workspace/hook-release"))})) await Bun.sleep(5);
}
${steerContextHook()}`;
}
