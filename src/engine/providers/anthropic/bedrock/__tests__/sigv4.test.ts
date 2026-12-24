import { describe, expect, it } from "bun:test";
import { signRequest } from "@/engine/providers/anthropic/bedrock/sigv4.ts";

// The published Signature Version 4 test suite: its example key pair, scope and clock.
const SUITE_CREDENTIALS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const SUITE_SCOPE = {
  region: "us-east-1",
  service: "service",
  now: new Date("2015-08-30T12:36:00Z"),
};
const SUITE_SESSION_TOKEN =
  "AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQWLWsKWHGBuFqwAeMicRXmxfpSPfIeoIYRqTflfKD8YUuwthAx7mSEI/qkPpKPi/kMcGdQrmGdeehM4IC1NtBmUpp2wUE8phUZampKsburEDy0KPkyQDYwT7WZ0wq5VSXDvp75YU9HFvlRd8Tx6q6fE8YQcHNVXAkiY9q6d+xo0rKwT38xVqr7ZD0u0iPPkUL64lIZbqBAz+scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA==";

interface Vector {
  name: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
  sessionToken?: string;
  signedHeaders: string;
  signature: string;
}

const VECTORS: Vector[] = [
  {
    name: "get-vanilla",
    method: "GET",
    path: "/",
    signedHeaders: "host;x-amz-date",
    signature: "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
  },
  {
    name: "post-vanilla",
    method: "POST",
    path: "/",
    signedHeaders: "host;x-amz-date",
    signature: "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
  },
  {
    name: "get-vanilla-query-order-key-case",
    method: "GET",
    path: "/?Param2=value2&Param1=value1",
    signedHeaders: "host;x-amz-date",
    signature: "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
  },
  {
    name: "get-vanilla-query-unreserved",
    method: "GET",
    path: "/?-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz=-._~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
    signedHeaders: "host;x-amz-date",
    signature: "9c3e54bfcdf0b19771a7f523ee5669cdf59bc7cc0884027167c21bb143a40197",
  },
  {
    name: "get-header-value-trim",
    method: "GET",
    path: "/",
    headers: { "My-Header1": " value1", "My-Header2": ' "a   b   c"' },
    signedHeaders: "host;my-header1;my-header2;x-amz-date",
    signature: "acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736",
  },
  {
    name: "post-header-key-sort",
    method: "POST",
    path: "/",
    headers: { "My-Header1": "value1" },
    signedHeaders: "host;my-header1;x-amz-date",
    signature: "c5410059b04c1ee005303aed430f6e6645f61f4dc9e1461ec8f8916fdf18852c",
  },
  {
    name: "post-x-www-form-urlencoded",
    method: "POST",
    path: "/",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": "13" },
    body: "Param1=value1",
    signedHeaders: "content-type;host;x-amz-date",
    signature: "ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
  },
  {
    name: "post-sts-header-before",
    method: "POST",
    path: "/",
    sessionToken: SUITE_SESSION_TOKEN,
    signedHeaders: "host;x-amz-date;x-amz-security-token",
    signature: "85d96828115b5dc0cfc3bd16ad9e210dd772bbebba041836c64533a82be05ead",
  },
];

describe("Signature Version 4", () => {
  for (const vector of VECTORS) {
    it(`signs the ${vector.name} test-suite request`, () => {
      const added = signRequest(
        {
          method: vector.method,
          url: new URL(`https://example.amazonaws.com${vector.path}`),
          headers: vector.headers ?? {},
          body: vector.body ?? "",
        },
        {
          ...SUITE_CREDENTIALS,
          ...(vector.sessionToken ? { sessionToken: vector.sessionToken } : {}),
        },
        SUITE_SCOPE,
      );
      expect(added.authorization).toBe(
        `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=${vector.signedHeaders}, Signature=${vector.signature}`,
      );
      expect(added["x-amz-date"]).toBe("20150830T123600Z");
      if (vector.sessionToken) expect(added["x-amz-security-token"]).toBe(vector.sessionToken);
    });
  }

  it("signs a model id path segment encoded once more than it is sent", () => {
    const sign = (path: string) =>
      signRequest(
        {
          method: "POST",
          url: new URL(`https://example.amazonaws.com${path}`),
          headers: {},
          body: "",
        },
        SUITE_CREDENTIALS,
        SUITE_SCOPE,
      ).authorization;
    expect(sign("/model/us.anthropic.claude-x-v1%3A0/invoke")).not.toBe(
      sign("/model/us.anthropic.claude-x-v1:0/invoke"),
    );
  });

  it("leaves transport-owned headers out of the signature", () => {
    const added = signRequest(
      {
        method: "POST",
        url: new URL("https://example.amazonaws.com/"),
        headers: { "User-Agent": "fixture", Connection: "close", "x-app": "cli" },
        body: "",
      },
      SUITE_CREDENTIALS,
      SUITE_SCOPE,
    );
    expect(added.authorization).toContain("SignedHeaders=host;x-amz-date;x-app,");
  });
});
