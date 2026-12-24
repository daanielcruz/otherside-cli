import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isContinuingSignInForm, signInForms, submitSignInForm } from "@/engine/accounts/login.ts";
import * as identityCenter from "@/engine/providers/anthropic/bedrock/identity-center.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { resetQuotaRefreshMetaForTests } from "@/engine/providers/quota-refresh.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { loadFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { maskKey } from "@/ui/panels/login/flow.ts";
import { createLoginPanel } from "@/ui/panels/login/string-view.ts";

let root: string;
let previousConfig: string | undefined;

function key(name: string | undefined, sequence = ""): KeyEventData {
  return {
    kind: "key",
    name,
    sequence,
    raw: sequence,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    fn: false,
    isPasted: false,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "api-key-login-panel-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  registerAllProviders();
});

afterEach(() => {
  // A login here leaves the quota module remembering this file's account; once the
  // config dir is gone, a later file's credentials would read as an account change
  // and drop the quota that file sets.
  resetQuotaRefreshMetaForTests();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

const API_KEY_ONLY_PROVIDERS = ["kimi", "deepseek", "minimax", "zai"] as const;

function mountedPanel(provider: "anthropic" | (typeof API_KEY_ONLY_PROVIDERS)[number]) {
  let close!: () => void;
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const panel = createLoginPanel(close, { initialProvider: provider });
  panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
  if (provider === "anthropic" || provider === "zai") panel.handleKey?.(key("2", "2"));
  return { panel, closed };
}

function paste(sequence: string): KeyEventData {
  return { ...key(undefined, sequence), isPasted: true };
}

function text(panel: ReturnType<typeof createLoginPanel>): string {
  return panel.render(80).map(stripAnsi).join("\n");
}

describe("Anthropic workspace entry", () => {
  it("trims and persists an optional workspace with the key", async () => {
    const { panel, closed } = mountedPanel("anthropic");
    try {
      panel.handleKey?.(paste(" fixture-anthropic-secret "));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste("  workspace-fixture  "));
      expect(text(panel)).toContain("workspace-fixture");
      expect(text(panel)).not.toContain("fixture-anthropic-secret");
      panel.handleKey?.(key("return"));
      await closed;
      expect(await loadFor("anthropic")).toEqual({
        apiKey: "fixture-anthropic-secret",
        workspaceId: "workspace-fixture",
      });
    } finally {
      panel.unmount?.();
    }
  });

  it("omits a whitespace-only workspace", async () => {
    const { panel, closed } = mountedPanel("anthropic");
    try {
      panel.handleKey?.(paste("fixture-key"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste("   "));
      panel.handleKey?.(key("return"));
      await closed;
      expect(await loadFor("anthropic")).toEqual({ apiKey: "fixture-key" });
    } finally {
      panel.unmount?.();
    }
  });

  it("switches editable fields with Tab, Shift-Tab and arrows without saving", async () => {
    const { panel } = mountedPanel("anthropic");
    try {
      panel.handleKey?.(paste("fixture-key"));
      panel.handleKey?.(key("tab"));
      panel.handleKey?.(paste("workspace"));
      panel.handleKey?.({ ...key("tab"), shift: true });
      panel.handleKey?.(paste("-edited"));
      expect(text(panel)).toContain(maskKey("fixture-key-edited"));
      panel.handleKey?.(key("down"));
      panel.handleKey?.(paste("-down"));
      panel.handleKey?.(key("up"));
      panel.handleKey?.(key("backspace"));
      expect(text(panel)).toContain(maskKey("fixture-key-edite"));
      expect(text(panel)).toContain("workspace-down");
      expect(await loadFor("anthropic")).toBeNull();
    } finally {
      panel.unmount?.();
    }
  });

  it.each(["escape", "left"])("backs out from workspace with %s without saving", async (name) => {
    const { panel } = mountedPanel("anthropic");
    try {
      panel.handleKey?.(paste("fixture-key"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste("workspace-fixture"));
      panel.handleKey?.(key(name));
      expect(text(panel)).toContain("navigate");
      expect(text(panel)).not.toContain("workspace-fixture");
      expect(await loadFor("anthropic")).toBeNull();
    } finally {
      panel.unmount?.();
    }
  });

  it.each([
    "\r",
    "\n",
    "workspace\r\ninjected",
  ])("rejects workspace paste containing %j and allows correction", async (invalid) => {
    const { panel, closed } = mountedPanel("anthropic");
    try {
      panel.handleKey?.(paste("fixture-key"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste(invalid));
      expect(text(panel)).toContain("Workspace ID must not contain line breaks.");
      panel.handleKey?.(key("return"));
      expect(text(panel)).toContain("Workspace ID must not contain line breaks.");
      expect(await loadFor("anthropic")).toBeNull();
      panel.handleKey?.(paste("workspace-corrected"));
      expect(text(panel)).not.toContain("must not contain");
      panel.handleKey?.(key("return"));
      await closed;
      expect(await loadFor("anthropic")).toEqual({
        apiKey: "fixture-key",
        workspaceId: "workspace-corrected",
      });
    } finally {
      panel.unmount?.();
    }
  });

  it.each([
    "workspace space",
    "workspace\tcontrol",
    "workspace-é",
  ])("rejects invalid workspace header characters in %j before saving", async (workspaceId) => {
    const { panel } = mountedPanel("anthropic");
    try {
      panel.handleKey?.(paste("fixture-key"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste(workspaceId));
      panel.handleKey?.(key("return"));
      expect(text(panel)).toContain("Workspace ID must use printable ASCII");
      expect(await loadFor("anthropic")).toBeNull();
    } finally {
      panel.unmount?.();
    }
  });

  it("does not save from the workspace field without a key", async () => {
    const { panel } = mountedPanel("anthropic");
    try {
      panel.handleKey?.(key("return"));
      expect(text(panel)).toContain("Enter next");
      panel.handleKey?.(key("tab"));
      panel.handleKey?.(paste("workspace-fixture"));
      panel.handleKey?.(key("return"));
      expect(await loadFor("anthropic")).toBeNull();
    } finally {
      panel.unmount?.();
    }
  });
});

for (const provider of API_KEY_ONLY_PROVIDERS) {
  it(`${provider} saves with one Enter and never shows or stores a workspace`, async () => {
    const { panel, closed } = mountedPanel(provider);
    try {
      panel.handleKey?.(paste("fixture-key"));
      panel.handleKey?.(key("tab"));
      panel.handleKey?.(key("up"));
      panel.handleKey?.(key("down"));
      expect(text(panel)).not.toContain("Workspace ID");
      panel.handleKey?.(key("return"));
      await closed;
      expect(await loadFor(provider)).toEqual({ apiKey: "fixture-key" });
      const [form] = signInForms(provider);
      if (!form || isContinuingSignInForm(form)) throw new Error(`${provider} has no key form`);
      await submitSignInForm(form, {
        apiKey: "fixture-replacement",
        workspaceId: "ignored-workspace",
      });
      expect(await loadFor(provider)).toEqual({ apiKey: "fixture-replacement" });
    } finally {
      panel.unmount?.();
    }
  });
}

for (const provider of ["zai", "anthropic"] as const) {
  describe(`${provider} login method selection`, () => {
    it("offers OAuth and a masked API key entry, then saves only the chosen provider", async () => {
      const apiKey = "fixture-glm-key.fixture-secret";
      await saveFor("kimi", { apiKey: "fixture-other-key" });
      let close!: () => void;
      const closed = new Promise<void>((resolve) => {
        close = resolve;
      });
      const panel = createLoginPanel(close, { initialProvider: provider });
      panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
      try {
        const choice = panel.render(80).map(stripAnsi).join("\n");
        expect(choice).toContain("OAuth");
        expect(choice).toContain("Use an API key");
        panel.handleKey?.(key("down"));
        panel.handleKey?.(key("return"));
        for (const character of apiKey) panel.handleKey?.(key(character, character));
        const entry = panel.render(80).map(stripAnsi).join("\n");
        expect(entry).toContain("API key");
        expect(entry).not.toContain(apiKey);
        panel.handleKey?.(key("return"));
        if (provider === "anthropic") {
          const workspace = panel.render(80).map(stripAnsi).join("\n");
          expect(workspace).toContain("Workspace ID");
          expect(workspace).toContain("(optional)");
          expect(workspace).toContain(maskKey(apiKey));
          expect(workspace).not.toContain(apiKey);
          expect(await loadFor(provider)).toBeNull();
          panel.handleKey?.(key("return"));
        }
        await closed;
        expect(await loadFor(provider)).toEqual({ apiKey });
        expect(await loadFor("kimi")).toEqual({ apiKey: "fixture-other-key" });
      } finally {
        panel.unmount?.();
      }
    });

    it("supports the API key shortcut and cancellation without saving", async () => {
      const panel = createLoginPanel(() => {}, { initialProvider: provider });
      panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
      try {
        panel.handleKey?.(key("2", "2"));
        expect(panel.render(80).map(stripAnsi).join("\n")).toContain("API key");
        panel.handleKey?.(key("escape"));
        expect(panel.render(80).map(stripAnsi).join("\n")).toContain("navigate");
        expect(await loadFor(provider)).toBeNull();
      } finally {
        panel.unmount?.();
      }
    });
  });
}

describe("Amazon Bedrock API key entry", () => {
  it("asks for the key, then a region that defaults to us-east-1", async () => {
    let close!: () => void;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    const panel = createLoginPanel(close, { initialProvider: "anthropic" });
    panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
    try {
      expect(text(panel)).toContain("3. Amazon Bedrock");
      panel.handleKey?.(key("3", "3"));
      expect(text(panel)).toContain("1. AWS IAM Identity Center");
      expect(text(panel)).toContain("2. Use a Bedrock API key");
      expect(text(panel)).toContain("3. Use an AWS access key");
      panel.handleKey?.(key("down"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste("fixture-bedrock-key-0000"));
      expect(text(panel)).toContain("Use a Bedrock API key");
      expect(text(panel)).toContain("AWS region");
      expect(text(panel)).toContain("us-east-1");
      expect(text(panel)).not.toContain("fixture-bedrock-key-0000");
      panel.handleKey?.(key("return"));
      expect(text(panel)).toContain("Enter save");
      panel.handleKey?.(key("return"));
      await closed;
      expect(await loadFor("anthropicBedrock")).toEqual({
        apiKey: "fixture-bedrock-key-0000",
        region: "us-east-1",
      });
    } finally {
      panel.unmount?.();
    }
  });

  it("refuses a region that is not an AWS region and keeps the entry", async () => {
    const panel = createLoginPanel(() => {}, { initialProvider: "anthropic" });
    panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
    try {
      panel.handleKey?.(key("3", "3"));
      panel.handleKey?.(key("2", "2"));
      panel.handleKey?.(paste("fixture-bedrock-key-0000"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste("mars"));
      panel.handleKey?.(key("return"));
      expect(text(panel)).toContain("Enter an AWS region such as us-east-1.");
      expect(await loadFor("anthropicBedrock")).toBeNull();
    } finally {
      panel.unmount?.();
    }
  });

  it("stores an access key with an optional session token", async () => {
    let close!: () => void;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    const panel = createLoginPanel(close, { initialProvider: "anthropic" });
    panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
    try {
      panel.handleKey?.(key("3", "3"));
      panel.handleKey?.(key("3", "3"));
      panel.handleKey?.(paste("AKIAFIXTUREFIXTURE00"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste("fixturesecretfixturesecretfixturesecret00"));
      const entry = text(panel);
      expect(entry).toContain("AKIAFIXTUREFIXTURE00");
      expect(entry).not.toContain("fixturesecretfixturesecretfixturesecret00");
      expect(entry).toContain("Session token");
      panel.handleKey?.(key("return"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(paste("eu-west-1"));
      panel.handleKey?.(key("return"));
      await closed;
      expect(await loadFor("anthropicBedrock")).toEqual({
        accessKeyId: "AKIAFIXTUREFIXTURE00",
        secretAccessKey: "fixturesecretfixturesecretfixturesecret00",
        region: "eu-west-1",
      });
    } finally {
      panel.unmount?.();
    }
  });

  it("offers no paste prompt while an Identity Center sign-in is starting", () => {
    const begin = spyOn(identityCenter, "beginIdentityCenterSignIn").mockRejectedValue(
      new Error("Fixture sign-in cancelled"),
    );
    const panel = createLoginPanel(() => {}, { initialProvider: "anthropic" });
    panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
    try {
      panel.handleKey?.(key("3", "3"));
      panel.handleKey?.(key("1", "1"));
      panel.handleKey?.(paste("https://d-0000000000.awsapps.com/start"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(key("return"));
      panel.handleKey?.(key("return"));
      const starting = text(panel);
      expect(starting).toContain("starting OAuth…");
      expect(starting).not.toContain("paste the URL/code");
      expect(starting).not.toContain("submit pasted code");
      expect(begin).toHaveBeenCalledTimes(1);
      panel.handleKey(key("escape"));
      expect(text(panel)).toContain("❯ 1. AWS IAM Identity Center");
    } finally {
      panel.unmount?.();
      begin.mockRestore();
    }
  });
});
