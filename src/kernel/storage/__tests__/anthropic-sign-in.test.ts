import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  type AnthropicTokens,
  type BedrockApiKeyCredential,
  type CredentialsBundle,
  credentialsPath,
  deleteFor,
  hasConfiguredProviderCredential,
  hasCredential,
  hasStoredSignIn,
  resolveAnthropicSignIn,
  saveAnthropicSignIn,
  saveFor,
  subscribeCredentialChanges,
} from "@/kernel/storage/credentials.ts";

const ENVIRONMENT_KEYS = [
  "OTHERSIDE_USE_BEDROCK",
  "OTHERSIDE_ANTHROPIC_API_KEY",
  "ANTHROPIC_API_KEY",
  "OTHERSIDE_ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_WORKSPACE_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
] as const;

const subscription: AnthropicTokens = {
  accessToken: "fixture-access-token",
  refreshToken: "fixture-refresh-token",
  expiresAt: 4e12,
};
const bedrockKey: BedrockApiKeyCredential = {
  apiKey: "fixture-bedrock-key",
  region: "eu-west-1",
};

function useAmbientAwsKeys(): void {
  process.env.AWS_ACCESS_KEY_ID = "FIXTUREACCESSKEYID";
  process.env.AWS_SECRET_ACCESS_KEY = "fixture-secret-access-key";
}

describe("Anthropic sign-in resolution", () => {
  let saved: Array<string | undefined>;

  beforeEach(() => {
    saved = ENVIRONMENT_KEYS.map((key) => process.env[key]);
    for (const key of ENVIRONMENT_KEYS) delete process.env[key];
  });

  afterEach(() => {
    ENVIRONMENT_KEYS.forEach((key, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });

  it("follows the stored selection when the variable is unset", () => {
    const bundle: CredentialsBundle = {
      anthropic: subscription,
      anthropicBedrock: bedrockKey,
      anthropicSignIn: "bedrock",
    };
    expect(resolveAnthropicSignIn(bundle)).toEqual({ lane: "bedrock", credential: bedrockKey });
    const { anthropicSignIn: _selection, ...direct } = bundle;
    expect(resolveAnthropicSignIn(direct)).toEqual({ lane: "oauth", credential: subscription });
  });

  it("selects Bedrock for the process when the variable is truthy", () => {
    process.env.OTHERSIDE_USE_BEDROCK = "1";
    const bundle: CredentialsBundle = { anthropic: subscription, anthropicBedrock: bedrockKey };
    expect(resolveAnthropicSignIn(bundle)?.lane).toBe("bedrock");
    process.env.OTHERSIDE_USE_BEDROCK = "true";
    expect(resolveAnthropicSignIn(bundle)?.lane).toBe("bedrock");
  });

  it("forces the direct sign-in when the variable is defined and falsy", () => {
    const bundle: CredentialsBundle = {
      anthropic: subscription,
      anthropicBedrock: bedrockKey,
      anthropicSignIn: "bedrock",
    };
    for (const value of ["0", "false", ""]) {
      process.env.OTHERSIDE_USE_BEDROCK = value;
      expect(resolveAnthropicSignIn(bundle)).toEqual({ lane: "oauth", credential: subscription });
    }
  });

  it("never falls back to a direct credential while Bedrock is selected", () => {
    process.env.OTHERSIDE_USE_BEDROCK = "1";
    process.env.ANTHROPIC_API_KEY = "fixture-environment-anthropic-key";
    const bundle: CredentialsBundle = { anthropic: subscription };
    expect(resolveAnthropicSignIn(bundle)).toBeNull();
    expect(hasConfiguredProviderCredential(bundle, "anthropic")).toBe(false);
    expect(hasCredential(bundle, "anthropic")).toBe(false);
  });

  it("never falls back to Bedrock while the direct sign-in is selected", () => {
    const bundle: CredentialsBundle = { anthropicBedrock: bedrockKey };
    expect(resolveAnthropicSignIn(bundle)).toBeNull();
    expect(hasConfiguredProviderCredential(bundle, "anthropic")).toBe(false);
    expect(hasCredential(bundle, "anthropic")).toBe(false);
  });

  it("ignores ambient AWS keys unless Bedrock is selected", () => {
    useAmbientAwsKeys();
    expect(resolveAnthropicSignIn({})).toBeNull();
    expect(hasConfiguredProviderCredential({}, "anthropic")).toBe(false);

    process.env.OTHERSIDE_USE_BEDROCK = "1";
    expect(resolveAnthropicSignIn({})).toEqual({
      lane: "bedrock",
      credential: {
        accessKeyId: "FIXTUREACCESSKEYID",
        secretAccessKey: "fixture-secret-access-key",
        region: "us-east-1",
      },
    });
    expect(hasConfiguredProviderCredential({}, "anthropic")).toBe(true);
  });

  it("keeps the direct lanes as they resolve today", () => {
    expect(resolveAnthropicSignIn({ anthropic: { apiKey: "fixture-stored-key" } })).toEqual({
      lane: "api_key",
      credential: { apiKey: "fixture-stored-key" },
    });
    process.env.ANTHROPIC_API_KEY = "fixture-environment-anthropic-key";
    expect(resolveAnthropicSignIn({ anthropic: subscription })).toEqual({
      lane: "api_key",
      credential: { apiKey: "fixture-environment-anthropic-key" },
    });
  });
});

describe("Anthropic sign-in storage", () => {
  const configDir = join(
    tmpdir(),
    `otherside-anthropic-sign-in-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    mkdirSync(configDir, { recursive: true });
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(configDir);
  });

  function stored(): CredentialsBundle {
    return JSON.parse(readFileSync(credentialsPath(), "utf8")) as CredentialsBundle;
  }

  it("selects Bedrock when a Bedrock sign-in completes and keeps the direct one", async () => {
    await saveFor("anthropic", subscription);
    await saveAnthropicSignIn({ lane: "bedrock", credential: bedrockKey });
    expect(stored()).toEqual({
      anthropic: subscription,
      anthropicBedrock: bedrockKey,
      anthropicSignIn: "bedrock",
    });
  });

  it("clears the selection when a direct sign-in completes and keeps the Bedrock one", async () => {
    await saveAnthropicSignIn({ lane: "bedrock", credential: bedrockKey });
    await saveAnthropicSignIn({ lane: "api_key", credential: { apiKey: "fixture-stored-key" } });
    expect(stored()).toEqual({
      anthropic: { apiKey: "fixture-stored-key" },
      anthropicBedrock: bedrockKey,
    });
    await saveAnthropicSignIn({ lane: "bedrock", credential: bedrockKey });
    await saveAnthropicSignIn({ lane: "oauth", credential: subscription });
    expect(stored().anthropicSignIn).toBeUndefined();
  });

  it("leaves the selection alone when a token is renewed", async () => {
    await saveAnthropicSignIn({ lane: "bedrock", credential: bedrockKey });
    await saveFor("anthropic", subscription);
    expect(stored().anthropicSignIn).toBe("bedrock");
    await saveAnthropicSignIn({ lane: "oauth", credential: subscription });
    await saveFor("anthropicBedrock", { ...bedrockKey, apiKey: "fixture-renewed-key" });
    expect(stored().anthropicSignIn).toBeUndefined();
  });

  it("reports a Bedrock credential change as an Anthropic one", async () => {
    const changes: string[] = [];
    const stop = subscribeCredentialChanges((provider) => changes.push(provider));
    try {
      await saveFor("anthropicBedrock", bedrockKey);
      await saveAnthropicSignIn({ lane: "bedrock", credential: bedrockKey });
    } finally {
      stop();
    }
    expect(changes).toEqual(["anthropic", "anthropic"]);
  });
});

describe("Anthropic sign-out", () => {
  const configDir = join(
    tmpdir(),
    `otherside-anthropic-sign-out-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    mkdirSync(configDir, { recursive: true });
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(configDir);
  });

  function store(bundle: CredentialsBundle): void {
    writeFileSync(credentialsPath(), JSON.stringify(bundle), { mode: 0o600 });
  }

  function stored(): CredentialsBundle {
    return JSON.parse(readFileSync(credentialsPath(), "utf8")) as CredentialsBundle;
  }

  it("removes every Anthropic sign-in and keeps other providers", async () => {
    store({
      anthropic: subscription,
      anthropicBedrock: bedrockKey,
      anthropicSignIn: "bedrock",
      kimi: { apiKey: "fixture-kimi-key" },
    });
    await deleteFor("anthropic");
    expect(stored()).toEqual({ kimi: { apiKey: "fixture-kimi-key" } });
  });

  it("leaves a credential stored under another key alone, and never signs in with it", async () => {
    const elsewhere = { bedrock: bedrockKey } as unknown as CredentialsBundle;
    store({ ...elsewhere, anthropic: subscription });
    const selection = process.env.OTHERSIDE_USE_BEDROCK;
    process.env.OTHERSIDE_USE_BEDROCK = "1";
    try {
      expect(resolveAnthropicSignIn(stored())).toBeNull();
    } finally {
      if (selection === undefined) delete process.env.OTHERSIDE_USE_BEDROCK;
      else process.env.OTHERSIDE_USE_BEDROCK = selection;
    }
    await deleteFor("anthropic");
    expect(stored()).toEqual(elsewhere);
  });

  it("finds something to remove when only a kept sign-in is stored", () => {
    expect(hasStoredSignIn({ anthropicBedrock: bedrockKey }, "anthropic")).toBe(true);
    expect(hasStoredSignIn({ anthropicSignIn: "bedrock" }, "anthropic")).toBe(true);
    expect(hasStoredSignIn({ kimi: { apiKey: "fixture-kimi-key" } }, "anthropic")).toBe(false);
  });
});
