import { describe, expect, test } from "bun:test";
import { userAgent } from "@/engine/providers/antigravity/fingerprint.ts";
import { callCodeAssist } from "@/engine/providers/antigravity/rpc.ts";
import {
  isolateTransportFixtures,
  startHttpFixture,
} from "@/engine/transport/__tests__/http1-fixture.ts";

isolateTransportFixtures();

describe("CodeAssist calls on the wire", () => {
  test("a POST body is written as the declared build writes it and is sized from those bytes", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
    });
    await callCodeAssist({
      url: "https://localhost/v1internal:loadCodeAssist",
      accessToken: "fixture-token",
      body: { project: "fixture,project", metadata: { ideType: "ANTIGRAVITY", tiers: [1, 2] } },
    });
    const payload = Buffer.from(
      '{"project":"fixture,project","metadata":{"ideType":"ANTIGRAVITY","tiers":[1,2]}}',
    );
    expect(fixture.received()).toEqual(
      Buffer.concat([
        Buffer.from(
          `POST /v1internal:loadCodeAssist HTTP/1.1\r\nHost: localhost\r\nUser-Agent: ${userAgent()}\r\nContent-Length: ${payload.length}\r\nAuthorization: Bearer fixture-token\r\nContent-Type: application/json\r\nAccept-Encoding: gzip\r\n\r\n`,
        ),
        payload,
      ]),
    );
  });

  test("a GET carries no Content-Type", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
    });
    await callCodeAssist({
      url: "https://localhost/v1internal/operations/fixture-operation",
      accessToken: "fixture-token",
    });
    expect(fixture.received().toString()).toBe(
      `GET /v1internal/operations/fixture-operation HTTP/1.1\r\nHost: localhost\r\nUser-Agent: ${userAgent()}\r\nAuthorization: Bearer fixture-token\r\nAccept-Encoding: gzip\r\n\r\n`,
    );
  });
});
