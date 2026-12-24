import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

async function writeFromSession(prompt: string): Promise<{ session: string; launch: string }> {
  const root = mkdtempSync(join(tmpdir(), "otherside-acp-sandbox-"));
  const launch = join(root, "launch");
  mkdirSync(launch);
  const peer = new ProtocolPeer(
    { sandbox: { enabled: true } },
    { OTHERSIDE_XAI_API_KEY: undefined, XAI_API_KEY: undefined },
    root,
    launch,
  );
  await peer.initialize(2);
  const sessionId = await peer.session();
  await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
  const response = await peer.prompt(sessionId, prompt);
  expect(response.error).toBeUndefined();
  await peer.idle(sessionId);
  return { session: peer.cwd, launch };
}

describe.skipIf(process.platform !== "darwin")("sandboxed Bash in an ACP session", () => {
  test("writes inside the session folder when the agent started elsewhere", async () => {
    const { session } = await writeFromSession("activity-write-session");
    expect(existsSync(join(session, "sandbox-write.txt"))).toBe(true);
  }, 30000);

  test("refuses writes inside the folder the agent process started in", async () => {
    const { launch } = await writeFromSession("activity-write-process");
    expect(existsSync(join(launch, "sandbox-write.txt"))).toBe(false);
  }, 30000);
});
