import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { addExtraSignIn, removeExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";
import { canRenderSubscriptDigits } from "@/terminal-runtime/terminal/glyph-support.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.ts";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import { buildStatuslineInput, renderNativeStatusline } from "../line-input.ts";

registerAllProviders();

let root: string;
let previousConfig: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "status-sign-in-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
});

afterEach(() => {
  closeSessionSignIns("status-extra");
  process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

function addEntry(): Promise<string> {
  return addExtraSignIn("anthropic", () => ({
    kind: "api_key",
    label: "Work",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "a".repeat(64) },
    credential: { apiKey: "fixture-status-key" },
  }));
}

function line(sessionId: string, provider = "anthropic") {
  return buildStatuslineInput({
    state: { provider, model: "claude-opus-5-5", permissionMode: "default" } as never,
    sessionId,
    version: "test",
    cwd: "/repo",
  });
}

describe("the status line names the session's sign-in", () => {
  test("adds nothing on the standard sign-in, also once the provider has an extra one", async () => {
    expect(line("status-standard")).not.toHaveProperty("sign_in");
    await addEntry();
    const input = line("status-standard");
    expect(input).not.toHaveProperty("sign_in");
    expect(renderNativeStatusline(input)).toStartWith("[Anthropic] ");
  });

  test("names an extra sign-in by the provider and its number as a subscript, never its label", async () => {
    await addEntry();
    openSessionSignIns("status-extra", { anthropic: "x1" });
    const input = line("status-extra");
    expect(input.sign_in).toEqual({ id: "x1", number: 2, label: "Work" });
    const row = renderNativeStatusline(input);
    expect(row).toStartWith("[Anthropic₂] ");
    expect(row).not.toContain("Work");
    expect(line("status-extra", "xai")).not.toHaveProperty("sign_in");
  });

  test("distinguishes a removed sign-in from the one now occupying its position", async () => {
    const id = await addEntry();
    openSessionSignIns("status-extra", { anthropic: id });
    await removeExtraSignIn("anthropic", id);
    const next = await addEntry();
    expect(renderNativeStatusline(line("status-extra"))).toStartWith(
      "[Anthropic · Removed sign-in] ",
    );
    openSessionSignIns("status-extra", { anthropic: next });
    expect(line("status-extra").sign_in).toEqual({ id: "x2", number: 2, label: "Work" });
  });

  test("writes a plain number where the terminal cannot draw subscripts, at the same width rule", () => {
    expect(providerSignInName("anthropic", 3, true)).toBe("Anthropic₃");
    expect(providerSignInName("anthropic", 12, true)).toBe("Anthropic₁₂");
    expect(providerSignInName("anthropic", 3, false)).toBe("Anthropic 3");
    expect(providerSignInName("anthropic", null, true)).toBe("Anthropic");
    expect(stringWidth(providerSignInName("anthropic", 12, true))).toBe("Anthropic".length + 2);
    expect(canRenderSubscriptDigits("linux")).toBe(false);
    expect(canRenderSubscriptDigits("ghostty")).toBe(true);
  });
});
