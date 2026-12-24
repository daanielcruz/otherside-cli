import { describe, expect, test } from "bun:test";
import type { AccessRequest } from "@/backend/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { approvalBodyLines, formatMatchCode } from "@/ui/panels/account/access-view.ts";
import { accountTrustRevocationText } from "@/ui/panels/account/data.ts";
import { pairBodyLines } from "@/ui/panels/account/pair-view.ts";

const request: AccessRequest = {
  requestId: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
  deviceId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  label: "Test phone",
  kind: "app",
  devicePub: new Uint8Array(32),
  commitment: new Uint8Array(32),
  expiresAt: Date.now() + 600_000,
};

function text(lines: string[]): string {
  return lines.map(stripAnsi).join("\n");
}

describe("account panel with the account key", () => {
  test("shows the match code and asks the user to compare it before approving", () => {
    const body = text(
      approvalBodyLines({ request, phase: "matching", code: "042917", error: null }),
    );
    expect(body).toContain("Approve Test phone (phone)?");
    expect(body).toContain(formatMatchCode("042917"));
    expect(body).toContain("042 917");
    expect(body).toContain("shows this same code");
  });

  test("never shows a code before the requester's answer checked out", () => {
    const body = text(approvalBodyLines({ request, phase: "waiting", code: null, error: null }));
    expect(body).toContain("Waiting for the device");
    expect(body).not.toMatch(/\d{3} \d{3}/);
  });

  test("explains that revoked account trust was erased", () => {
    expect(
      accountTrustRevocationText({
        reason: "unpaired",
        recordedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toBe("This CLI was unlinked. Its account key and device certificate were erased.");
  });

  test("says the CLI joined the account after an account link", () => {
    const body = text(
      pairBodyLines(
        {
          phase: "confirmed",
          error: null,
          handle: null,
        },
        40,
      ),
    );
    expect(body).toContain("Linked to your account");
  });
});
