import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { DEFAULT_CONFIG, saveConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  type ProviderSlug,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import { Broker } from "@/store/app-store/broker.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createLoginPanel } from "@/ui/panels/login/string-view.ts";

const CREDENTIAL_ENV = [
  "OTHERSIDE_DEEPSEEK_API_KEY",
  "DEEPSEEK_API_KEY",
  "OTHERSIDE_KIMI_API_KEY",
  "KIMI_API_KEY",
  "OTHERSIDE_MINIMAX_API_KEY",
  "MINIMAX_API_KEY",
  "OTHERSIDE_OPENAI_API_KEY",
  "OPENAI_API_KEY",
  "OTHERSIDE_OPENAI_BASE_URL",
  "OTHERSIDE_ANTHROPIC_API_KEY",
  "ANTHROPIC_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
] as const;

const escapeKey: KeyEventData = {
  kind: "key",
  name: "escape",
  sequence: "",
  raw: "",
  fn: false,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  isPasted: false,
};
const context = { requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} };

let root: string;
let previousConfigDir: string | undefined;
let broker: Broker | undefined;
const savedEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "login-close-rule-"));
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  for (const name of CREDENTIAL_ENV) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  registerAllProviders();
  await saveConfig({ ...DEFAULT_CONFIG, defaultProvider: "codex", defaultModel: "gpt-6.1-terra" });
});

afterEach(() => {
  broker?.release();
  broker = undefined;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  removeScratch(root);
});

async function ticks(count = 20): Promise<void> {
  for (let tick = 0; tick < count; tick++) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** A sign-in panel opened over a session that starts on `provider`, with `stored` on disk. */
async function openPanel(provider: ProviderId, stored: CredentialsBundle = {}) {
  for (const [slug, credential] of Object.entries(stored)) {
    await saveFor(slug as ProviderSlug, credential as never);
  }
  broker = new Broker(
    {
      provider,
      model: "fixture-model",
      effort: null,
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    },
    {
      findModel: (route) => route,
      effortLevelsForModel: () => [],
      defaultEffortForModel: () => null,
      defaultModelForProvider: () => "fixture-default",
    },
  );
  let closed = false;
  const panel = createLoginPanel(
    () => {
      closed = true;
    },
    { broker },
  );
  panel.mount?.(context);
  await ticks();
  return {
    panel,
    route: () => broker?.read().provider,
    closed: () => closed,
    text: () => panel.render(100).map(stripAnsi).join("\n"),
  };
}

describe("the provider list", () => {
  test("never says a provider is required, even before stored credentials are read", () => {
    const panel = createLoginPanel(() => {}, {
      config: { ...DEFAULT_CONFIG, defaultProvider: "codex" },
    });
    panel.mount?.(context);
    const text = panel.render(100).map(stripAnsi).join("\n");
    panel.unmount?.();
    expect(text).toContain("Choose a provider to authenticate.");
    expect(text).not.toContain("required");
  });
});

describe("leaving sign-in without signing in", () => {
  test("closes when the only usable provider holds a key in the environment", async () => {
    process.env.OTHERSIDE_KIMI_API_KEY = "fixture-kimi-key";
    const opened = await openPanel("codex");
    opened.panel.handleKey(escapeKey);
    await ticks();
    expect(opened.closed()).toBe(true);
    expect(opened.route()).toBe("kimi");
  });

  test("moves a signed-out session to the first signed-in provider", async () => {
    const opened = await openPanel("codex", { deepseek: { apiKey: "fixture-deepseek-key" } });
    opened.panel.handleKey(escapeKey);
    await ticks();
    expect(opened.closed()).toBe(true);
    expect(opened.route()).toBe("deepseek");
  });

  test("stays open on the session's provider when nothing is signed in", async () => {
    const opened = await openPanel("codex");
    opened.panel.handleKey(escapeKey);
    await ticks();
    expect(opened.closed()).toBe(false);
    expect(opened.route()).toBe("codex");
  });

  test("keeps a session that can already run where it is", async () => {
    const opened = await openPanel("deepseek", { deepseek: { apiKey: "fixture-deepseek-key" } });
    opened.panel.handleKey(escapeKey);
    await ticks();
    expect(opened.closed()).toBe(true);
    expect(opened.route()).toBe("deepseek");
  });
});
