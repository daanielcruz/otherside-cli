import { describe, expect, test } from "bun:test";
import type { PairHandle } from "@/backend/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { pairBodyLines } from "@/ui/panels/account/pair-view.ts";

function pairHandle(): PairHandle {
  return {
    qr: "QR PLACEHOLDER",
    payload: "OS4:PAYLOAD",
    userCode: "ABCD-2345",
    expiresInSeconds: 900,
    accessRequested: Promise.resolve(false),
    matchCode: Promise.resolve(null),
    awaiting: new Promise(() => {}),
    cancel() {},
  };
}

describe("remote device-approved pairing view", () => {
  test("shows the approval code and backend TTL", () => {
    const text = pairBodyLines(
      {
        phase: "awaiting",
        error: null,
        handle: pairHandle(),
      },
      40,
    )
      .map(stripAnsi)
      .join("\n");

    expect(text).toContain("Scan with the otherside app (link new device)");
    expect(text).toContain("Approval code");
    expect(text).toContain("ABCD-2345");
    expect(text).toContain("Awaiting approval");
    expect(text).toContain("Code expires after 15 min");
  });

  test("shows the six-digit comparison fallback after manual code entry", () => {
    const text = pairBodyLines(
      {
        phase: "awaiting",
        error: null,
        handle: pairHandle(),
        matchCode: "042917",
      },
      40,
    )
      .map(stripAnsi)
      .join("\n");

    expect(text).toContain("042 917");
    expect(text).toContain("both devices show the same code");
    expect(text).not.toContain("QR PLACEHOLDER");
  });

  test("explains why an approval without the account key waits on a linked device", () => {
    const text = pairBodyLines(
      {
        phase: "awaiting",
        error: null,
        handle: pairHandle(),
        accessRequested: true,
      },
      40,
    )
      .map(stripAnsi)
      .join("\n");

    expect(text).toContain("Account approval needed");
    expect(text).toContain("did not include the account key");
    expect(text).toContain("account key changed after approval");
    expect(text).toContain("device already linked to the account");
    expect(text).not.toContain("QR PLACEHOLDER");
  });

  test("renders consumed-code failures without treating them as expiry", () => {
    const text = pairBodyLines(
      {
        phase: "failed",
        error: "Link code was already used — generate a new code",
        handle: null,
      },
      40,
    )
      .map(stripAnsi)
      .join("\n");

    expect(text).toContain("Linking failed");
    expect(text).toContain("already used");
  });
});
