import { describe, expect, it } from "bun:test";
import { listenForOAuthCallback, parseSubmittedCallback } from "@/kernel/std/oauth-callback.ts";

const STATE = "fixture-state";

describe("parseSubmittedCallback", () => {
  it("reads code and state from a pasted redirect URL", () => {
    expect(
      parseSubmittedCallback(`http://localhost:1/cb?code=fixture-code&state=${STATE}`, STATE),
    ).toEqual({ ok: true, code: "fixture-code", state: STATE });
  });

  it("reads a code#state pair and trims surrounding whitespace", () => {
    expect(parseSubmittedCallback(`  fixture-code#${STATE}\n`, STATE)).toEqual({
      ok: true,
      code: "fixture-code",
      state: STATE,
    });
  });

  it("keeps a bare code that contains a colon", () => {
    expect(parseSubmittedCallback(`fixture:code#${STATE}`, STATE)).toEqual({
      ok: true,
      code: "fixture:code",
      state: STATE,
    });
    expect(parseSubmittedCallback("fixture:code", STATE)).toEqual({
      ok: true,
      code: "fixture:code",
      state: STATE,
    });
  });

  it("rejects a state other than the one this sign-in issued", () => {
    expect(parseSubmittedCallback("fixture-code#other", STATE).ok).toBe(false);
    expect(
      parseSubmittedCallback("http://localhost:1/cb?code=fixture-code&state=other", STATE).ok,
    ).toBe(false);
    expect(parseSubmittedCallback("http://localhost:1/cb?code=fixture-code", STATE).ok).toBe(false);
  });

  it("rejects a redirect URL without a code", () => {
    expect(parseSubmittedCallback(`http://localhost:1/cb?state=${STATE}`, STATE)).toEqual({
      ok: false,
      error: "Missing authorization code.",
    });
  });
});

function listener(state: string) {
  const callback = listenForOAuthCallback({
    providerLabel: "Fixture",
    callbackPath: "/callback",
    ports: [0],
    state,
    signal: new AbortController().signal,
  });
  return { callback, address: `http://127.0.0.1:${callback.port}/callback` };
}

describe("closing the callback listener", () => {
  it("the browser gets its page even when the listener is closed as soon as the code arrives", async () => {
    for (let round = 0; round < 20; round++) {
      const { callback, address } = listener("fixture-state");
      const closed = callback.result.finally(() => callback.close());
      const response = await fetch(`${address}?code=fixture-code&state=fixture-state`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Fixture");
      expect(await closed).toEqual({ code: "fixture-code", state: "fixture-state" });
      await expect(fetch(address)).rejects.toThrow();
    }
  });

  it("closing before any response arrives drops the waiting connections and frees the port", async () => {
    const { callback, address } = listener("fixture-state");
    void callback.result.catch(() => {});
    expect((await fetch(address.replace("/callback", "/elsewhere"))).status).toBe(404);
    callback.close();
    await expect(fetch(address)).rejects.toThrow();
  });
});
