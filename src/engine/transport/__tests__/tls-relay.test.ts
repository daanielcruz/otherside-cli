import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as tls from "node:tls";
import { sendChunkedRequest, sendSizedRequest } from "@/engine/transport/http1-socket.ts";
import { _setRelayClockForTesting, stopTlsRelay } from "@/engine/transport/tls-relay.ts";
import { relayBinaryPath } from "@/engine/transport/tls-relay-binary.ts";
import { nativeHelpersRoot } from "@/kernel/std/fs/paths.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import { FIXTURE_TLS, useFixtureRelay } from "./http1-fixture.ts";

useFixtureRelay();

let origin: tls.Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (origin ? origin.close(() => resolve()) : resolve()));
  origin = undefined;
});

async function startOrigin(onRequest: (socket: tls.TLSSocket) => void): Promise<number> {
  origin = tls.createServer(FIXTURE_TLS, (socket) => {
    socket.on("error", () => {});
    socket.once("data", () => onRequest(socket));
  });
  await new Promise<void>((resolve) => origin?.listen(0, "127.0.0.1", resolve));
  const address = origin.address();
  if (!address || typeof address === "string") throw new Error("origin has no TCP port");
  return address.port;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function installedRelays(): string[] {
  return readdirSync(nativeHelpersRoot())
    .filter((name) => name.startsWith("tls-relay-"))
    .map((name) =>
      join(nativeHelpersRoot(), name, process.platform === "win32" ? "tls-relay.exe" : "tls-relay"),
    );
}

async function okRequest(port: number): Promise<number> {
  const response = await sendSizedRequest(
    { url: new URL(`https://localhost:${port}/`), headerLines: [], payload: Buffer.alloc(0) },
    0,
  );
  for await (const _ of response.body);
  return response.status;
}

function relayProcess(): string[] | undefined {
  const table = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,pgid=,command="]).stdout.toString();
  return table
    .split("\n")
    .map((row) => row.trim().split(/\s+/))
    .find((row) => row[1] === String(process.pid) && row[3]?.includes("tls-relay"));
}

async function until(holds: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !holds(); tries += 1) await Bun.sleep(10);
  expect(holds()).toBe(true);
}

describe("TLS relay", () => {
  test.skipIf(process.platform === "win32")("leaves the terminal's foreground job", async () => {
    const port = await startOrigin((socket) =>
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
    );
    expect(await okRequest(port)).toBe(200);
    const relay = relayProcess();
    expect(relay).toBeDefined();
    expect(relay?.[2]).toBe(relay?.[0]);
  });

  test.skipIf(process.platform === "win32")(
    "stops once no connection has used it for the idle period, and starts again on the next",
    async () => {
      const idle: { milliseconds: number; run: () => void }[] = [];
      _setRelayClockForTesting({
        now: () => 0,
        schedule(milliseconds, run) {
          const entry = { milliseconds, run };
          idle.push(entry);
          return () => void idle.splice(idle.indexOf(entry), 1);
        },
      });
      try {
        const waiting: tls.TLSSocket[] = [];
        const port = await startOrigin((socket) => void waiting.push(socket));
        const answerRequest = async (): Promise<void> => {
          await until(() => waiting.length > 0);
          waiting.shift()?.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        };
        const answer = okRequest(port);
        await until(() => relayProcess() !== undefined && waiting.length > 0);
        expect(idle).toEqual([]);
        await answerRequest();
        expect(await answer).toBe(200);
        await until(() => idle.length === 1);
        expect(idle[0]?.milliseconds).toBe(5 * 60 * 1000);

        idle[0]?.run();
        await until(() => relayProcess() === undefined);

        const again = okRequest(port);
        await until(() => relayProcess() !== undefined);
        await answerRequest();
        expect(await again).toBe(200);
      } finally {
        _setRelayClockForTesting(null);
      }
    },
  );

  test("delivers each response chunk while the rest is still to come", async () => {
    let sendSecond = (): void => {};
    const secondAllowed = new Promise<void>((resolve) => {
      sendSecond = resolve;
    });
    const port = await startOrigin((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nfirst\r\n");
      void secondAllowed.then(() => socket.end("6\r\nsecond\r\n0\r\n\r\n"));
    });
    const response = await sendChunkedRequest({
      url: new URL(`https://localhost:${port}/stream`),
      headerLines: ["Transfer-Encoding: chunked"],
      payload: Buffer.from("{}"),
    });
    const reader = response.body[Symbol.asyncIterator]();
    const first = await reader.next();
    expect(Buffer.from(first.value ?? []).toString()).toBe("first");
    sendSecond();
    const second = await reader.next();
    expect(Buffer.from(second.value ?? []).toString()).toBe("second");
    expect((await reader.next()).done).toBe(true);
  });

  test("installs the carried relay once, under its digest, and rewrites a damaged copy", async () => {
    const port = await startOrigin((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    });
    expect(await okRequest(port)).toBe(200);
    const carried = sha256(readFileSync(relayBinaryPath));
    const [installed] = installedRelays();
    if (!installed) throw new Error("no relay installed");
    expect(installed).toContain(`tls-relay-${carried.slice(0, 16)}`);
    expect(sha256(readFileSync(installed))).toBe(carried);

    await stopTlsRelay();
    writeFileSync(installed, "damaged");
    expect(await okRequest(port)).toBe(200);
    expect(sha256(readFileSync(installed))).toBe(carried);
    expect(installedRelays()).toHaveLength(1);
  });

  test("a relay that cannot start fails the request and opens no other TLS connection", async () => {
    let reached = false;
    const port = await startOrigin((socket) => {
      reached = true;
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    });
    const runtimeTls = spyOn(tls, "connect");
    const savedConfig = process.env.OTHERSIDE_CONFIG_DIR;
    await stopTlsRelay();
    // A file where the install folder belongs: the relay cannot be written.
    process.env.OTHERSIDE_CONFIG_DIR = relayBinaryPath;
    try {
      await expect(okRequest(port)).rejects.toThrow("antigravity transport");
      expect(runtimeTls).not.toHaveBeenCalled();
      expect(reached).toBe(false);
    } finally {
      restoreEnvVar("OTHERSIDE_CONFIG_DIR", savedConfig);
      runtimeTls.mockRestore();
    }
    expect(await okRequest(port)).toBe(200);
  });

  test("a refused connection reports the socket error the classifier reads", async () => {
    const port = await startOrigin(() => {});
    await new Promise<void>((resolve) => origin?.close(() => resolve()));
    origin = undefined;
    await expect(okRequest(port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  test("an untrusted certificate fails verification", async () => {
    const port = await startOrigin(() => {});
    const saved = process.env.NODE_EXTRA_CA_CERTS;
    await stopTlsRelay();
    delete process.env.NODE_EXTRA_CA_CERTS;
    try {
      await expect(okRequest(port)).rejects.toMatchObject({
        code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      });
    } finally {
      restoreEnvVar("NODE_EXTRA_CA_CERTS", saved);
      await stopTlsRelay();
    }
  });
});
