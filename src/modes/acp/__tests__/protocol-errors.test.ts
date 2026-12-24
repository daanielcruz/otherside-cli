import { afterEach, describe, expect, test } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import { invalidParams, ProtocolError, protocolFailure } from "@/modes/acp/protocol/errors.ts";
import { closeProtocolPeers } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

describe("ACP protocol errors", () => {
  test("serializes field data beside the unmodified refusal message", () => {
    let failure: unknown;
    try {
      invalidParams("context window is required", { field: "contextWindow" });
    } catch (error) {
      failure = error;
    }
    expect(JSON.stringify(protocolFailure(failure))).toBe(
      '{"code":-32602,"message":"context window is required","data":{"field":"contextWindow"}}',
    );
  });

  test("omits data entirely from errors that do not supply it", () => {
    const failure = protocolFailure(new ProtocolError(-32602, "Invalid account parameters."));
    expect(failure).toEqual({ code: -32602, message: "Invalid account parameters." });
    expect(failure).not.toHaveProperty("data");
    expect(JSON.stringify(failure)).toBe('{"code":-32602,"message":"Invalid account parameters."}');
  });
});
