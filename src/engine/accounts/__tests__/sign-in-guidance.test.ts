import { afterEach, describe, expect, test } from "bun:test";
import { notSignedInMessage, signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";

const initialKind = getRuntimeKind();

afterEach(() => {
  setRuntimeKind(initialKind);
});

describe("sign-in guidance names what the current surface offers", () => {
  test("the terminal opens the provider's sign-in with /login", () => {
    setRuntimeKind("interactive");
    expect(notSignedInMessage("codex")).toBe("not logged in to Codex — run `/login codex`");
  });

  test("print mode sends the user to an interactive session to sign in once", () => {
    setRuntimeKind("print");
    expect(notSignedInMessage("zai")).toBe(
      "not logged in to Z.AI — run `otherside` and sign in with `/login zai`",
    );
  });

  test("a piped run has no prompt either, so it is sent to an interactive session too", () => {
    setRuntimeKind("piped");
    expect(notSignedInMessage("kimi")).toBe(
      "not logged in to Kimi — run `otherside` and sign in with `/login kimi`",
    );
  });

  test("an ACP client signs in from its own account settings, never a slash command", () => {
    setRuntimeKind("acp");
    const guidance = signInGuidance("anthropic");
    expect(guidance).toBe("sign in to Anthropic in your client's account settings");
    expect(guidance).not.toContain("/login");
  });

  test("no surface names a command the CLI does not have", () => {
    for (const kind of ["interactive", "print", "piped", "acp", null] as const) {
      setRuntimeKind(kind);
      expect(signInGuidance("deepseek")).not.toContain("otherside login");
    }
  });
});
