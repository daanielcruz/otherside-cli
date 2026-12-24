import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentTokens } from "@/engine/providers/antigravity/auth.ts";
import * as transport from "@/engine/transport/http1-socket.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import wire from "./fixtures/code-assist-wire.json";

let configDir: string;
let isolatedEnv: IsolatedTestEnv | undefined;
let sendSpy: ReturnType<typeof spyOn> | undefined;
// A stored refresh token shaped like the service's: two slashes after its version digit.
const REFRESH_TOKEN = `1//${"r".repeat(wire.tokenRefresh.refreshTokenLength - 3)}`;

async function* replyBytes(text: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(text, "utf8");
}

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "token-refresh-form-test-"));
  isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  await saveFor("antigravity", {
    accessToken: "expired-access",
    refreshToken: REFRESH_TOKEN,
    expiresAt: Date.now() - 1,
  });
});

afterEach(() => {
  sendSpy?.mockRestore();
  sendSpy = undefined;
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(configDir);
});

test("a token refresh sends its form fields sorted by name", async () => {
  sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => ({
    status: 200,
    headers: new Map(),
    body: replyBytes(JSON.stringify({ access_token: "fresh-access", expires_in: 3600 })),
  }));

  await currentTokens();

  const [input] = sendSpy.mock.calls[0] as Parameters<typeof transport.sendSizedRequest>;
  const body = Buffer.from(input.payload).toString("utf8");
  expect([...new URLSearchParams(body).keys()]).toEqual(wire.tokenRefresh.keys);
  expect(new URLSearchParams(body).get("refresh_token")).toBe(REFRESH_TOKEN);
  expect(Buffer.byteLength(body)).toBe(wire.tokenRefresh.contentLength);
});
