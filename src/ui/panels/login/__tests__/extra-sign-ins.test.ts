import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import * as taskOutput from "@/engine/background/tasks/output-files.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { claimSession, releaseSession } from "@/engine/session/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { credentialsPath, saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { buildProviderRows } from "@/ui/panels/login/flow.ts";
import { createLoginPanel } from "@/ui/panels/login/string-view.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

const SESSION = "00000000-0000-4000-8000-00000000b001";
const ENVIRONMENT_KEYS = [
  "OTHERSIDE_USE_BEDROCK",
  "ANTHROPIC_API_KEY",
  "OTHERSIDE_ANTHROPIC_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "OTHERSIDE_DEEPSEEK_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;
const saved = new Map<string, string | undefined>();
let root: string;
let previousConfig: string | undefined;
let panel: StringViewPanel | undefined;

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

const digit = (value: number) => key(String(value), String(value));

function open(initialProvider: ProviderId = "anthropic", rows = 24): StringViewPanel {
  panel = createLoginPanel(
    mock(() => {}),
    { initialProvider },
  );
  panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {}, terminalRows: () => rows });
  return panel;
}

function text(view: StringViewPanel): string {
  return view
    .render(120)
    .map(stripAnsi)
    .map((line) =>
      line
        .replace(/[│╭╮╰╯─]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .join("\n");
}

async function settle(): Promise<void> {
  for (let tick = 0; tick < 5; tick++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

beforeEach(async () => {
  registerAllProviders();
  for (const name of ENVIRONMENT_KEYS) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  root = mkdtempSync(join(tmpdir(), "login-extra-sign-ins-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  await saveFor("anthropic", { apiKey: "fixture-login-standard" });
  await addExtraSignIn("anthropic", () => ({
    kind: "api_key",
    label: "Work",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "b".repeat(64) },
    credential: { apiKey: "fixture-login-entry-9876" },
  }));
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  closeSessionSignIns(SESSION);
  releaseSession(SESSION);
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("/login lists a provider's extra sign-ins", () => {
  it("keeps identities and actions in the detail and the cursor separate from session use", async () => {
    const tokens = {
      accessToken: "fixture-access",
      refreshToken: "fixture-refresh",
      expiresAt: 4e12,
      accountEmail: "fixture@example.com",
    };
    await saveFor("anthropic", tokens);
    await addExtraSignIn("anthropic", () => ({
      kind: "oauth",
      label: "Personal",
      addedAt: "2026-11-12T00:00:00.000Z",
      install: {},
      credential: { ...tokens, accountEmail: "personal@example.com" },
    }));
    const view = open();
    view.handleKey(key("down"));
    view.handleKey(key("down"));
    const lines = view
      .render(80)
      .map(stripAnsi)
      .map((line) => line.trim());
    const title = lines.indexOf("Anthropic");
    expect(lines.slice(title, title + 6)).toEqual([
      "Anthropic",
      "1. Anthropic   · OAuth   · in use",
      "2. Anthropic₂  · API Key",
      "❯ 3. Anthropic₃  · OAuth",
      "",
      "4. Add an extra sign-in",
    ]);
    expect(lines.join("\n")).not.toMatch(/@|Work|Personal|9876|Amazon Bedrock|Sign in with/);
    expect(lines.slice(title).join("\n").match(/❯/g)).toHaveLength(1);
    view.handleKey(key("return"));
    expect(text(view)).toContain("Anthropic₃, Personal, subscription, pe****@example.com");
    expect(text(view)).toContain("1. Sign in again");
    expect(text(view)).toContain("2. Remove");
  });

  it("shows consecutive extra sign-ins without writing display numbers back", async () => {
    const entries = {
      x4: { kind: "api_key", credential: { apiKey: "fixture-key-4444" }, install: {}, number: 5 },
      x2: {
        kind: "api_key",
        credential: { apiKey: "fixture-key-2222" },
        install: {},
        label: "Work",
      },
    };
    const fixture = JSON.stringify({
      anthropic: { apiKey: "fixture-login-standard" },
      extraSignIns: { anthropic: { entries, next: 5 } },
    });
    writeFileSync(credentialsPath(), fixture);
    const view = open();
    expect(text(view)).toContain("2. Anthropic₂ · API Key\n3. Anthropic₃ · API Key");
    expect(text(view)).not.toMatch(/Work|2222|4444/);
    view.handleKey(digit(2));
    expect(text(view)).toContain("Anthropic₂, Work, api key, key ending 2222");
    view.handleKey(key("left"));
    expect(text(view)).toContain("❯ 2. Anthropic₂ · API Key");
    view.handleKey(digit(3));
    expect(text(view)).toContain("Anthropic₃, API key 3, api key, key ending 4444");
    await settle();
    expect(readFileSync(credentialsPath(), "utf8")).toBe(fixture);
  });

  it("returns to the same provider row after entering from the provider list", async () => {
    await saveFor("deepseek", { apiKey: "fixture-deepseek" });
    panel = createLoginPanel(() => {});
    panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
    for (const row of buildProviderRows(null)) {
      if (row.id === "deepseek") break;
      panel.handleKey(key("down"));
    }
    expect(text(panel)).toContain("❯ DeepSeek");
    panel.handleKey(key("return"));
    expect(text(panel)).toContain("❯ 1. DeepSeek · API Key · in use");
    panel.handleKey(key("escape"));
    expect(text(panel)).toContain("❯ DeepSeek");
  });

  it("cancels OAuth back to the chosen method without mixing standard and extra flows", async () => {
    const flow = getProviderConfig("anthropic")?.beginLogin;
    if (flow?.kind !== "oauth_pkce" || !flow.extraSignIns) throw new Error("Missing login methods");
    const standard = spyOn(flow, "begin").mockRejectedValue(new Error("Fixture cancelled"));
    const extra = mock(async () => {
      throw new Error("Fixture cancelled");
    });
    const add = spyOn(flow.extraSignIns, "open").mockReturnValue({
      forms: [],
      begin: extra,
      stored: () => null,
    });
    try {
      const view = open();
      view.handleKey(digit(1));
      expect(standard).not.toHaveBeenCalled();
      view.handleKey(digit(2));
      expect(standard).toHaveBeenCalledTimes(1);
      view.handleKey(key("escape"));
      await settle();
      expect(text(view)).toContain("❯ 2. Sign in with Anthropic (OAuth)");
      view.handleKey(key("escape"));
      view.handleKey(digit(3));
      expect(add).toHaveBeenCalledWith({ kind: "add" });
      view.handleKey(key("return"));
      expect(extra).toHaveBeenCalledTimes(1);
      expect(standard).toHaveBeenCalledTimes(1);
      view.handleKey(key("left"));
      await settle();
      expect(text(view)).toContain("❯ 1. Sign in with Anthropic (OAuth)");
      view.handleKey(key("left"));
      expect(text(view)).toContain("❯ 3. Add an extra sign-in");
    } finally {
      add.mockRestore();
      standard.mockRestore();
    }
  });

  it("marks only the session's stable ID, never its position or the stored standard lane", () => {
    const active = spyOn(taskOutput, "getActiveSessionId").mockReturnValue(SESSION);
    try {
      const entries = {
        x3: { kind: "api_key", credential: { apiKey: "fixture-key-3333" }, install: {} },
        x8: { kind: "api_key", credential: { apiKey: "fixture-key-8888" }, install: {} },
      };
      writeFileSync(
        credentialsPath(),
        JSON.stringify({
          anthropic: { apiKey: "fixture-login-standard" },
          extraSignIns: { anthropic: { entries, next: 9 } },
        }),
      );
      openSessionSignIns(SESSION, { anthropic: "x8" });
      const view = open();
      expect(text(view)).toContain("3. Anthropic₃ · API Key · in use");
      expect(text(view).match(/in use/g)).toHaveLength(1);
      view.handleKey(digit(1));
      expect(text(view)).toContain("1. Anthropic API key");
      expect(text(view)).not.toContain("in use");
      view.handleKey(key("left"));
      openSessionSignIns(SESSION, { anthropic: "x7" });
      expect(text(view)).not.toContain("in use");
    } finally {
      active.mockRestore();
    }
  });

  it("offers standard setup without fabricating a standard account when only extras exist", () => {
    const entries = { x1: { kind: "api_key", credential: { apiKey: "fixture-key" }, install: {} } };
    writeFileSync(credentialsPath(), JSON.stringify({ extraSignIns: { anthropic: { entries } } }));
    const view = open();
    expect(text(view)).toContain("❯ 1. Anthropic₂ · API Key\n\n2. Set up the standard sign-in");
    expect(text(view)).toContain("3. Add an extra sign-in");
    expect(text(view)).not.toContain("in use");
    view.handleKey(digit(2));
    expect(text(view)).toContain("1. Sign in with Anthropic (OAuth)");
    view.handleKey(key("escape"));
    expect(text(view)).toContain("❯ 2. Set up the standard sign-in");
  });

  it("keeps every account and the add action reachable in a 20-row terminal", () => {
    const entries = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [
        `x${index + 1}`,
        { kind: "api_key", credential: { apiKey: `fixture-key-${index}` }, install: {} },
      ]),
    );
    writeFileSync(
      credentialsPath(),
      JSON.stringify({
        anthropic: { apiKey: "fixture-login-standard" },
        extraSignIns: { anthropic: { entries, next: 33 } },
      }),
    );
    const view = open("anthropic", 20);
    for (let position = 1; position <= 34; position++) {
      const lines = view.render(80).map(stripAnsi);
      expect(lines.length).toBeLessThanOrEqual(13);
      expect(lines.filter((line) => /❯ \d+\./.test(line))).toHaveLength(1);
      expect(lines.join("\n")).toContain(`❯ ${position}. `);
      view.handleKey(key("down"));
    }
    expect(text(view)).toContain("❯ 1. Anthropic");
    view.handleKey(key("up"));
    expect(text(view)).toContain("33. Anthropic₃₃ · API Key\n\n❯ 34. Add an extra sign-in");
    view.handleKey(key("up"));
    view.handleKey(key("return"));
    expect(text(view)).toContain("Anthropic₃₃, API key 33");
    view.handleKey(key("escape"));
    expect(text(view)).toContain("❯ 33. Anthropic₃₃");
  });

  it.each(["left", "escape"])("restores each menu and shortcut cursor with %s", (back) => {
    const view = open();
    view.handleKey(digit(3));
    view.handleKey(digit(3));
    view.handleKey(digit(2));
    expect(text(view)).toContain("AWS region");
    view.handleKey(key(back));
    expect(text(view)).toContain("❯ 2. Use a Bedrock API key");
    view.handleKey(key(back));
    expect(text(view)).toContain("❯ 3. Amazon Bedrock");
    view.handleKey(key(back));
    expect(text(view)).toContain("❯ 3. Add an extra sign-in");
    view.handleKey(digit(2));
    view.handleKey(digit(2));
    expect(text(view)).toContain("Remove Work?");
    view.handleKey(key(back));
    expect(text(view)).toContain("❯ 2. Remove");
    view.handleKey(digit(1));
    expect(text(view)).toContain("Workspace ID");
    view.handleKey(key(back));
    expect(text(view)).toContain("❯ 1. Sign in again");
    view.handleKey(key(back));
    expect(text(view)).toContain("❯ 2. Anthropic₂");
    view.handleKey(key(back));
    expect(text(view)).toContain("Choose a provider to authenticate.");
  });

  it("says how many open sessions use an entry before removing it, and removes only it", async () => {
    claimSession({ sessionId: SESSION, cwd: root, client: "terminal", clientName: null });
    openSessionSignIns(SESSION, { anthropic: "x1" });
    const view = open();
    view.handleKey(digit(2));
    expect(text(view)).toContain("1. Sign in again");
    view.handleKey(digit(2));
    expect(text(view)).toContain(
      "Remove Work? 1 open session uses it and will stop at its next message.",
    );
    view.handleKey(key("return"));
    await settle();
    expect(text(view)).toContain("Removed Work.");
    const bundle = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    expect(bundle.extraSignIns.anthropic.entries).toEqual({});
    expect(bundle.anthropic).toEqual({ apiKey: "fixture-login-standard" });
  });

  it("adds an API-key entry without touching the standard sign-in", async () => {
    const view = open();
    view.handleKey(digit(3));
    expect(text(view)).toContain("2. Use an API key");
    expect(text(view)).not.toContain("extra sign-in,");
    view.handleKey(digit(2));
    view.handleKey({ ...key(undefined, "fixture-login-added-5555"), isPasted: true });
    view.handleKey(key("return"));
    view.handleKey(key("return"));
    await settle();
    expect(text(view)).toContain("Signed in to an extra Anthropic sign-in.");
    const bundle = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    expect(bundle.anthropic).toEqual({ apiKey: "fixture-login-standard" });
    expect(bundle.extraSignIns.anthropic.entries.x2.credential).toEqual({
      apiKey: "fixture-login-added-5555",
    });
  });

  it("renews an existing entry without adding a new one or changing its label", async () => {
    const view = open();
    view.handleKey(digit(2));
    view.handleKey(digit(1));
    view.handleKey({ ...key(undefined, "fixture-renewed"), isPasted: true });
    view.handleKey(key("return"));
    view.handleKey(key("return"));
    await settle();
    const bundle = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    expect(Object.keys(bundle.extraSignIns.anthropic.entries)).toEqual(["x1"]);
    expect(bundle.extraSignIns.anthropic.entries.x1).toMatchObject({
      label: "Work",
      credential: { apiKey: "fixture-renewed" },
    });
    expect(bundle.anthropic).toEqual({ apiKey: "fixture-login-standard" });
  });

  it("keeps a grouped Bedrock form on the extra sign-in path", async () => {
    const view = open();
    view.handleKey(digit(3));
    view.handleKey(digit(3));
    view.handleKey(digit(2));
    view.handleKey({ ...key(undefined, "fixture-bedrock"), isPasted: true });
    view.handleKey(key("return"));
    view.handleKey(key("return"));
    await settle();
    expect(text(view)).toContain("Signed in to an extra Anthropic sign-in.");
    const bundle = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    expect(bundle.anthropicSignIn).toBeUndefined();
    expect(bundle.anthropicBedrock).toBeUndefined();
    expect(bundle.extraSignIns.anthropic.entries.x2).toMatchObject({
      kind: "bedrock",
      credential: { apiKey: "fixture-bedrock", region: "us-east-1" },
    });
  });

  it("offers the only OAuth method without starting it when the standard account is selected", async () => {
    await saveFor("xai", {
      accessToken: "fixture-access",
      refreshToken: "fixture",
      expiresAt: 4e12,
    });
    const view = open("xai");
    expect(text(view)).toContain("1. xAI · OAuth · in use");
    view.handleKey(key("return"));
    expect(text(view)).toContain("❯ 1. Sign in with xAI (OAuth)");
    expect(text(view)).not.toContain("starting OAuth");
  });

  it("distinguishes a ZCode login with an issued key from a manually entered key", async () => {
    await saveFor("zai", { zcodeJwtToken: "fixture-jwt", apiKey: "fixture-issued" });
    expect(text(open("zai"))).toContain("1. Z.AI · OAuth · in use");
  });

  it("recognizes a stored Codex key without a stored sign-in menu", async () => {
    await saveFor("codex", { apiKey: "fixture-codex-key" });
    expect(text(open("codex"))).toContain("1. Codex · API Key · in use");
  });

  it("counts a standard key supplied by the environment", () => {
    process.env.OTHERSIDE_DEEPSEEK_API_KEY = "fixture-env-key";
    expect(text(open("deepseek"))).toContain("1. DeepSeek · API Key · in use");
  });

  it("opens the key form at once for a provider whose only sign-in is a key", async () => {
    await saveFor("deepseek", { apiKey: "fixture-deepseek-standard" });
    const view = open("deepseek");
    expect(text(view)).toContain("1. DeepSeek · API Key · in use");
    expect(text(view)).toContain("2. Add an extra sign-in");
    view.handleKey(digit(1));
    expect(text(view)).toContain("1. Use an API key");
    view.handleKey(key("escape"));
    view.handleKey(digit(2));
    view.handleKey({ ...key(undefined, "fixture-deepseek-added-7777"), isPasted: true });
    view.handleKey(key("return"));
    await settle();
    expect(text(view)).toContain("Signed in to an extra DeepSeek sign-in.");
    const bundle = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    expect(bundle.deepseek).toEqual({ apiKey: "fixture-deepseek-standard" });
    expect(bundle.extraSignIns.deepseek.entries.x1).toMatchObject({
      kind: "api_key",
      install: {},
      credential: { apiKey: "fixture-deepseek-added-7777" },
    });
  });
});
