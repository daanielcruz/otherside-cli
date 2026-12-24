import { describe, expect, test } from "bun:test";
import { encodeQrV4 } from "@/backend/app/qr-payload.ts";
import { base45Decode } from "./qr-decode.ts";

const DEVICE_ID = "12345678-1234-4567-89ab-123456789abc";

describe("pairing QR payload", () => {
  test("v4 appends the link secret after the user code", () => {
    const linkSecret = new Uint8Array(32).fill(4);
    const payload = encodeQrV4({
      deviceId: DEVICE_ID,
      pub: new Uint8Array(32).fill(1),
      nonce: new Uint8Array(32).fill(2),
      fingerprintHex: "03".repeat(32),
      userCode: "ABCD-2345",
      linkSecret,
    });

    expect(payload.startsWith("OS4:")).toBe(true);
    const packed = base45Decode(payload.slice("OS4:".length));
    expect(packed.length).toBe(154);
    expect(packed[0]).toBe(4);
    expect(new TextDecoder().decode(packed.slice(113, 122))).toBe("ABCD-2345");
    expect(packed.slice(-32)).toEqual(linkSecret);
  });

  test("v4 refuses a link secret that is not 32 bytes", () => {
    expect(() =>
      encodeQrV4({
        deviceId: DEVICE_ID,
        pub: new Uint8Array(32),
        nonce: new Uint8Array(32),
        fingerprintHex: "00".repeat(32),
        userCode: "ABCD-2345",
        linkSecret: new Uint8Array(31),
      }),
    ).toThrow("link secret");
  });

  test("rejects user codes outside the backend format", () => {
    expect(() =>
      encodeQrV4({
        deviceId: DEVICE_ID,
        pub: new Uint8Array(32),
        nonce: new Uint8Array(32),
        fingerprintHex: "00".repeat(32),
        userCode: "invalid",
        linkSecret: new Uint8Array(32),
      }),
    ).toThrow("XXXX-XXXX");
  });
});
