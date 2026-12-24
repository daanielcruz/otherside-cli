import { describe, expect, test } from "bun:test";
import { base64UrlEncode, createPkcePair, s256Challenge } from "../pkce.ts";

/** RFC 7636 Appendix B. */
const SPEC_VERIFIER_OCTETS = [
  116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105,
  214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121,
];
const SPEC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const SPEC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const UNRESERVED = /^[A-Za-z0-9\-._~]+$/;

describe("PKCE", () => {
  test("the specification's verifier encodes and hashes to its published challenge", async () => {
    expect(base64UrlEncode(new Uint8Array(SPEC_VERIFIER_OCTETS))).toBe(SPEC_VERIFIER);
    expect(await s256Challenge(SPEC_VERIFIER)).toBe(SPEC_CHALLENGE);
  });

  test("a verifier is long enough, made of unreserved characters, and paired with its S256 challenge", async () => {
    const pair = await createPkcePair();

    expect(pair.method).toBe("S256");
    expect(pair.verifier.length).toBeGreaterThanOrEqual(43);
    expect(pair.verifier.length).toBeLessThanOrEqual(128);
    expect(pair.verifier).toMatch(UNRESERVED);
    expect(pair.challenge).toBe(await s256Challenge(pair.verifier));
    expect(pair.challenge).not.toBe(pair.verifier);
  });

  test("every pair is new", async () => {
    const verifiers = await Promise.all(Array.from({ length: 64 }, () => createPkcePair()));

    expect(new Set(verifiers.map((pair) => pair.verifier)).size).toBe(64);
  });
});
