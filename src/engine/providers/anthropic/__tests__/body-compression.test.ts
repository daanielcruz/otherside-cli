import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
  _resetBodyCompressionForTests,
  compressesRequestBody,
  padCompressedBody,
  postMessagesBody,
} from "@/engine/providers/anthropic/body-compression.ts";
import { applyCchAttestation } from "@/engine/providers/anthropic/cch.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages?beta=true";
const LARGE_BODY = JSON.stringify({ text: "a".repeat(4096) });
const BODY_WITH_ATTESTATION = JSON.stringify({
  system: [{ type: "text", text: "x-anthropic-billing-header: cch=00000;" }],
  text: "a".repeat(4096),
});
const NO_ENV: NodeJS.ProcessEnv = {};

const originalFetch = globalThis.fetch;

interface SentRequest {
  body: string;
  compress: unknown;
}

function captureFetch(responses: Response[]): SentRequest[] {
  const sent: SentRequest[] = [];
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit & { compress?: unknown }) => {
    sent.push({ body: String(init?.body), compress: init?.compress });
    return responses.shift() ?? new Response("ok");
  }) as unknown as typeof fetch;
  return sent;
}

function refusal(status: number, body = "", headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

beforeEach(() => {
  _resetBodyCompressionForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  _resetBodyCompressionForTests();
});

describe("compressesRequestBody", () => {
  it("compresses a body of 4096 characters or more to the first-party host", () => {
    expect(compressesRequestBody(MESSAGES_URL, "a".repeat(4096), NO_ENV, STANDARD_SIGN_IN)).toBe(
      true,
    );
    expect(compressesRequestBody(MESSAGES_URL, "a".repeat(4095), NO_ENV, STANDARD_SIGN_IN)).toBe(
      false,
    );
  });

  it("never compresses for Anthropic-compatible third-party hosts", () => {
    for (const url of [
      "https://api.deepseek.com/anthropic/v1/messages",
      "https://api.minimax.io/anthropic/v1/messages",
      "https://api.moonshot.ai/anthropic/v1/messages",
      "http://127.0.0.1:8080/v1/messages",
    ]) {
      expect(compressesRequestBody(url, LARGE_BODY, NO_ENV, STANDARD_SIGN_IN)).toBe(false);
    }
  });

  it("keeps the body plain behind a proxy unless the host bypasses it", () => {
    for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"]) {
      expect(
        compressesRequestBody(
          MESSAGES_URL,
          LARGE_BODY,
          { [key]: "http://proxy.test:8080" },
          STANDARD_SIGN_IN,
        ),
      ).toBe(false);
    }
    const proxied = { HTTPS_PROXY: "http://proxy.test:8080" };
    expect(
      compressesRequestBody(
        MESSAGES_URL,
        LARGE_BODY,
        {
          ...proxied,
          NO_PROXY: "api.anthropic.com",
        },
        STANDARD_SIGN_IN,
      ),
    ).toBe(true);
    expect(
      compressesRequestBody(
        MESSAGES_URL,
        LARGE_BODY,
        { ...proxied, no_proxy: ".anthropic.com" },
        STANDARD_SIGN_IN,
      ),
    ).toBe(true);
    expect(
      compressesRequestBody(
        MESSAGES_URL,
        LARGE_BODY,
        { ...proxied, NO_PROXY: "*" },
        STANDARD_SIGN_IN,
      ),
    ).toBe(true);
  });

  it("keeps the body plain with an extra CA bundle", () => {
    expect(
      compressesRequestBody(
        MESSAGES_URL,
        LARGE_BODY,
        { NODE_EXTRA_CA_CERTS: "/tmp/ca.pem" },
        STANDARD_SIGN_IN,
      ),
    ).toBe(false);
  });
});

describe("padCompressedBody", () => {
  it("appends a newline and nothing more at the low end", () => {
    expect(padCompressedBody("{}", () => 0)).toBe("{}\n");
  });

  it("appends at most 256 spaces or tabs", () => {
    const padded = padCompressedBody("{}", () => 0.999_999);
    expect(padded.startsWith("{}\n")).toBe(true);
    expect(padded.length - 3).toBe(256);
    expect(/^[ \t]*$/.test(padded.slice(3))).toBe(true);
  });
});

describe("postMessagesBody", () => {
  it("sends an eligible body gzipped, padded and attested over the padded bytes", async () => {
    const sent = captureFetch([new Response("ok")]);
    await postMessagesBody(
      MESSAGES_URL,
      BODY_WITH_ATTESTATION,
      { method: "POST" },
      STANDARD_SIGN_IN,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.compress).toBe("gzip");
    const wireBody = sent[0]?.body ?? "";
    expect(/\n[ \t]*$/.test(wireBody)).toBe(true);
    expect(wireBody).not.toContain("cch=00000");
    const unattested = wireBody.replace(/cch=[0-9a-f]{5}/, "cch=00000");
    expect(applyCchAttestation(unattested)).toBe(wireBody);
  });

  it("sends a small body plain", async () => {
    const sent = captureFetch([new Response("ok")]);
    await postMessagesBody(MESSAGES_URL, "{}", { method: "POST" }, STANDARD_SIGN_IN);
    expect(sent[0]?.compress).toBeUndefined();
    expect(sent[0]?.body).toBe("{}");
  });

  it("resends plain and stays plain after a refusal that did not come from the API", async () => {
    const sent = captureFetch([refusal(415), new Response("ok"), new Response("ok")]);
    const resp = await postMessagesBody(
      MESSAGES_URL,
      LARGE_BODY,
      { method: "POST" },
      STANDARD_SIGN_IN,
    );
    expect(await resp.text()).toBe("ok");
    expect(sent.map((request) => request.compress)).toEqual(["gzip", undefined]);
    expect(sent[1]?.body).toBe(LARGE_BODY);

    await postMessagesBody(MESSAGES_URL, LARGE_BODY, { method: "POST" }, STANDARD_SIGN_IN);
    expect(sent[2]?.compress).toBeUndefined();
  });

  it("resends plain when the API reports the body as invalid JSON", async () => {
    const invalidJson = JSON.stringify({
      type: "error",
      error: { type: "invalid_request_error", message: "The request body is not valid JSON: eof" },
    });
    const sent = captureFetch([
      refusal(400, invalidJson, { "request-id": "req_011abc", "cf-ray": "abc-SJC" }),
      new Response("ok"),
    ]);
    await postMessagesBody(MESSAGES_URL, LARGE_BODY, { method: "POST" }, STANDARD_SIGN_IN);
    expect(sent.map((request) => request.compress)).toEqual(["gzip", undefined]);
  });

  it("returns an ordinary API rejection without resending", async () => {
    const forbidden = JSON.stringify({
      type: "error",
      error: { type: "permission_error", message: "OAuth token does not meet scope requirement" },
    });
    const sent = captureFetch([refusal(403, forbidden, { "request-id": "req_011abc" })]);
    const resp = await postMessagesBody(
      MESSAGES_URL,
      LARGE_BODY,
      { method: "POST" },
      STANDARD_SIGN_IN,
    );
    expect(resp.status).toBe(403);
    expect(await resp.text()).toBe(forbidden);
    expect(sent).toHaveLength(1);
  });

  it("puts a gzip body on the wire that inflates to the padded JSON", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const raw = new Uint8Array(await request.arrayBuffer());
        return Response.json({
          encoding: request.headers.get("content-encoding"),
          inflated: new TextDecoder().decode(Bun.gunzipSync(raw)),
        });
      },
    });
    try {
      globalThis.fetch = mock((_input: unknown, init?: RequestInit) =>
        originalFetch(`http://localhost:${server.port}/`, init),
      ) as unknown as typeof fetch;
      const resp = await postMessagesBody(
        MESSAGES_URL,
        LARGE_BODY,
        { method: "POST" },
        STANDARD_SIGN_IN,
      );
      const echoed = (await resp.json()) as { encoding: string; inflated: string };
      expect(echoed.encoding).toBe("gzip");
      expect(echoed.inflated.startsWith(`${LARGE_BODY}\n`)).toBe(true);
      expect(echoed.inflated.trimEnd()).toBe(LARGE_BODY);
    } finally {
      server.stop(true);
    }
  });
});
