import { describe, expect, test } from "bun:test";
import { clearedAuthenticationMessage } from "@/kernel/mcp/outcome-message.ts";

describe("clear authentication outcome", () => {
  test.each([
    ["revoked", "Signed out of weather on the server and removed its authentication here.", false],
    ["local", "Authentication cleared for weather.", false],
    [
      "revocation-failed",
      "Authentication for weather removed from this computer, but signing out on the server failed.",
      true,
    ],
  ] as const)("a %s sign-out says where it took effect", (outcome, text, isError) => {
    expect(clearedAuthenticationMessage("weather", outcome)).toEqual({ text, isError });
  });
});
