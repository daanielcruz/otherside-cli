import { describe, expect, test } from "bun:test";
import { applyCchAttestation } from "../cch.ts";

const BILLING_LINE =
  "x-anthropic-billing-header: cc_version=2.1.206.abc; cc_entrypoint=cli; cch=00000;";

function requestBody(input: {
  model?: string;
  maxTokens?: number;
  metadata?: string;
  said?: string;
}): string {
  return JSON.stringify({
    model: input.model ?? "claude-sonnet-5",
    max_tokens: input.maxTokens ?? 8192,
    metadata: { user_id: input.metadata ?? "fixture-a" },
    messages: [{ role: "user", content: [{ type: "text", text: input.said ?? "hello" }] }],
    system: [
      { type: "text", text: BILLING_LINE },
      { type: "text", text: "system prompt" },
    ],
  });
}

interface SignedBody {
  messages: unknown;
  system: { text: string }[];
}

function signed(body: string): SignedBody {
  return JSON.parse(applyCchAttestation(body));
}

function token(body: string): string {
  return signed(body).system[0]?.text.match(/cch=([0-9a-f]{5});$/)?.[1] ?? "";
}

describe("CCH attestation", () => {
  test("hashes metadata bytes", () => {
    expect(token(requestBody({ metadata: "fixture-a" }))).toBe("ca5e7");
    expect(token(requestBody({ metadata: "fixture-b" }))).toBe("86a9a");
  });

  test("excludes model and max_tokens", () => {
    expect(token(requestBody({ model: "claude-opus-4-8", maxTokens: 64000 }))).toBe("ca5e7");
  });

  test("signs its own line and leaves a conversation that quotes one as it was", () => {
    const quotes = [
      BILLING_LINE,
      "cch=00000",
      `"system":[{"type":"text","text":"${BILLING_LINE}"}]`,
      JSON.stringify({ system: [{ type: "text", text: BILLING_LINE }] }),
    ];
    for (const said of quotes) {
      const body = requestBody({ said });
      expect(signed(body).messages).toEqual(JSON.parse(body).messages);
      expect(token(body)).toMatch(/^[0-9a-f]{5}$/);
      expect(token(body)).not.toBe("00000");
    }
  });

  test("leaves a body without the line as it was", () => {
    const body = JSON.stringify({
      messages: [{ role: "user", content: BILLING_LINE }],
      system: [{ type: "text", text: "cch=00000" }],
    });
    expect(applyCchAttestation(body)).toBe(body);
  });
});
