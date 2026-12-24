import { describe, expect, test } from "bun:test";
import { isBlockedAddress } from "../address-guard.ts";
import { parseMonitorInput } from "../input.ts";

const BASE = { description: "watch", timeout_ms: 300_000 };

describe("parseMonitorInput", () => {
  test("reads a command watch", () => {
    expect(parseMonitorInput({ ...BASE, command: "tail -f app.log" })).toEqual({
      description: "watch",
      timeoutMs: 300_000,
      source: { kind: "command", command: "tail -f app.log" },
    });
  });

  test("reads a socket watch with its subprotocols", () => {
    expect(
      parseMonitorInput({ ...BASE, ws: { url: "wss://events.example.com/s", protocols: ["v1"] } }),
    ).toEqual({
      description: "watch",
      timeoutMs: 300_000,
      source: { kind: "socket", url: "wss://events.example.com/s", protocols: ["v1"] },
    });
  });

  test("takes exactly one source", () => {
    const expected = {
      issues: [{ code: "custom", path: [], message: "exactly one of command or ws" }],
    };
    expect(parseMonitorInput(BASE)).toEqual(expected);
    expect(parseMonitorInput({ ...BASE, command: "true", ws: { url: "ws://localhost" } })).toEqual(
      expected,
    );
  });

  test("refuses a command with characters an approval would hide", () => {
    const parsed = parseMonitorInput({ ...BASE, command: "echo \u001b[2Khidden" });
    expect(parsed).toEqual({
      issues: [
        {
          code: "custom",
          path: ["command"],
          message:
            "command contains control characters that would be hidden in the approval dialog",
        },
      ],
    });
    expect("issues" in parseMonitorInput({ ...BASE, command: "printf 'a\\tb'\necho c" })).toBe(
      false,
    );
  });

  test("refuses a socket URL that is not plain ws or wss", () => {
    for (const url of ["https://example.com", "ws://user:secret@example.com", "ws://exämple.com"]) {
      const parsed = parseMonitorInput({ ...BASE, ws: { url } });
      expect("issues" in parsed && parsed.issues[0]?.path).toEqual(["ws", "url"]);
    }
  });

  test("refuses repeated or malformed subprotocols", () => {
    const parsed = parseMonitorInput({
      ...BASE,
      ws: { url: "ws://localhost", protocols: ["v1", "v1", "bad token"] },
    });
    expect("issues" in parsed && parsed.issues.map((issue) => issue.message)).toEqual([
      "protocol must be an RFC 6455 token",
      "protocols must be unique",
    ]);
  });

  test("bounds timeout_ms by the declared minimum and maximum", () => {
    const short = parseMonitorInput({ ...BASE, timeout_ms: 999, command: "true" });
    const long = parseMonitorInput({ ...BASE, timeout_ms: 3_600_001, command: "true" });
    expect("issues" in short && short.issues[0]?.code).toBe("too_small");
    expect("issues" in long && long.issues[0]?.message).toBe("timeout_ms must be ≤ 3600000");
  });
});

describe("isBlockedAddress", () => {
  test("blocks private, link-local, shared and unspecified ranges", () => {
    for (const address of [
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.100.100.200",
      "0.0.0.0",
      "fd00::1",
      "fe80::1",
      "::",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
    ]) {
      expect(isBlockedAddress(address)).toBe(true);
    }
  });

  test("leaves loopback and public addresses reachable", () => {
    for (const address of ["127.0.0.1", "::1", "8.8.8.8", "2606:4700::1111", "example.com"]) {
      expect(isBlockedAddress(address)).toBe(false);
    }
  });
});
