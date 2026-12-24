import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  type BedrockSsoCredential,
  type CredentialsBundle,
  credentialsPath,
} from "@/kernel/storage/credentials.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createLoginPanel } from "@/ui/panels/login/string-view.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

const subscription = {
  accessToken: "fixture-access-token",
  refreshToken: "fixture-refresh-token",
  expiresAt: 4e12,
  accountEmail: "fixture@example.com",
};
const identityCenter: BedrockSsoCredential = {
  startUrl: "https://d-0000000000.awsapps.com/start",
  ssoRegion: "eu-central-1",
  region: "eu-west-1",
  accountId: "000000000002",
  roleName: "FixtureRole",
  clientId: "fixture-client-id",
  clientSecret: "fixture-client-secret",
  clientSecretExpiresAt: 4e12,
  accessToken: "fixture-sso-access-token",
  accessTokenExpiresAt: 4e12,
};

const ENVIRONMENT_KEYS = [
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_USE_BEDROCK",
  "ANTHROPIC_API_KEY",
  "OTHERSIDE_ANTHROPIC_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
] as const;
const savedEnvironment = new Map<string, string | undefined>();
const originalFetch = globalThis.fetch;
let root: string;
let panel: StringViewPanel | undefined;
let requests: string[];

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

function digit(value: number): KeyEventData {
  return key(String(value), String(value));
}

function paste(sequence: string): KeyEventData {
  return { ...key(undefined, sequence), isPasted: true };
}

function store(bundle: CredentialsBundle): void {
  writeFileSync(credentialsPath(), JSON.stringify(bundle), { mode: 0o600 });
}

function stored(): CredentialsBundle {
  return JSON.parse(readFileSync(credentialsPath(), "utf8")) as CredentialsBundle;
}

function open(): { panel: StringViewPanel; closed: ReturnType<typeof mock> } {
  const closed = mock(() => {});
  panel = createLoginPanel(closed, { initialProvider: "anthropic" });
  panel.mount?.({ requestRender() {}, pushFocus() {}, popFocus() {} });
  return { panel, closed };
}

function text(view: StringViewPanel): string {
  return view.render(100).map(stripAnsi).join("\n");
}

function rows(view: StringViewPanel): string[] {
  return view
    .render(100)
    .map(stripAnsi)
    .map((line) =>
      line
        .replace(/[│╭╮╰╯─]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => /^(❯ ?)?\d+\. /.test(line));
}

async function settle(): Promise<void> {
  for (let tick = 0; tick < 5; tick++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  registerAllProviders();
  for (const name of ENVIRONMENT_KEYS) {
    savedEnvironment.set(name, process.env[name]);
    delete process.env[name];
  }
  root = mkdtempSync(join(tmpdir(), "anthropic-sign-ins-"));
  process.env.OTHERSIDE_CONFIG_DIR = root;
  requests = [];
  globalThis.fetch = mock((url: string | URL | Request) => {
    requests.push(String(url));
    return Promise.resolve(new Response("{}", { status: 500 }));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  globalThis.fetch = originalFetch;
  for (const [name, value] of savedEnvironment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeScratch(root);
});

describe("Anthropic sign-in methods", () => {
  it("offers the subscription, the API key and one Amazon Bedrock row", () => {
    const { panel } = open();
    expect(rows(panel)).toEqual([
      "❯ 1. Sign in with Anthropic (OAuth)",
      "2. Use an API key",
      "3. Amazon Bedrock",
    ]);
  });

  it("opens the three ways in to Amazon Bedrock under one heading", () => {
    const { panel } = open();
    panel.handleKey?.(digit(3));
    expect(text(panel)).toContain("Anthropic · Amazon Bedrock");
    expect(rows(panel)).toEqual([
      "❯ 1. AWS IAM Identity Center",
      "2. Use a Bedrock API key",
      "3. Use an AWS access key",
    ]);
  });

  it("selects Bedrock when a Bedrock form completes and keeps the subscription", async () => {
    store({ anthropic: subscription });
    const { panel, closed } = open();
    panel.handleKey(digit(1));
    panel.handleKey?.(digit(4));
    panel.handleKey?.(digit(2));
    panel.handleKey?.(paste("fixture-bedrock-key-0000"));
    panel.handleKey?.(key("return"));
    panel.handleKey?.(key("return"));
    await settle();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual({
      anthropic: subscription,
      anthropicBedrock: { apiKey: "fixture-bedrock-key-0000", region: "us-east-1" },
      anthropicSignIn: "bedrock",
    });
  });
});

describe("Anthropic stored sign-ins", () => {
  it("lists every held sign-in above the methods with the one in use marked", () => {
    store({
      anthropic: subscription,
      anthropicBedrock: identityCenter,
      anthropicSignIn: "bedrock",
    });
    const { panel } = open();
    expect(rows(panel)).toEqual([
      "❯ 1. Anthropic · Amazon Bedrock · in use",
      "2. Add an extra sign-in",
    ]);
    expect(text(panel)).not.toContain("FixtureRole");
    expect(text(panel)).not.toContain("@example.com");
    panel.handleKey(key("return"));
    expect(rows(panel)).toEqual([
      "❯ 1. Anthropic account fi****@example.com",
      "2. Amazon Bedrock · IAM Identity Center FixtureRole · 0000****0002 · eu-west-1 in use",
      "3. Sign in with Anthropic (OAuth)",
      "4. Use an API key",
      "5. Amazon Bedrock",
    ]);
    expect(text(panel)).not.toContain("fixture-access-token");
    expect(text(panel)).not.toContain("fixture-sso-access-token");
  });

  it.each([40, 32])("keeps the Bedrock status visible at %i columns", (width) => {
    store({
      anthropicBedrock: identityCenter,
      anthropicSignIn: "bedrock",
      extraSignIns: {
        anthropic: {
          entries: {
            x1: { kind: "api_key", credential: { apiKey: "fixture-extra" }, install: {} },
          },
        },
      },
    });
    const { panel } = open();
    const account = () =>
      panel
        .render(width)
        .map(stripAnsi)
        .find((line) => line.includes("1. Anthropic"));
    expect(account()).toMatch(/❯ 1\. Anthropic .*Bedrock .*in use\s*$/);
    panel.handleKey(key("down"));
    expect(account()).toMatch(/^\s+1\. Anthropic .*Bedrock .*in use\s*$/);
    expect(rows(panel)[0]).toBe("1. Anthropic · Amazon Bedrock · in use");
  });

  it("puts the subscription back in use with no browser approval", async () => {
    store({
      anthropic: subscription,
      anthropicBedrock: identityCenter,
      anthropicSignIn: "bedrock",
    });
    const { panel, closed } = open();
    panel.handleKey(digit(1));
    panel.handleKey?.(digit(1));
    await settle();
    expect(text(panel)).toContain("Now using Anthropic account fi****@example.com.");
    expect(stored()).toEqual({ anthropic: subscription, anthropicBedrock: identityCenter });
    expect(requests).toEqual([]);
    panel.handleKey?.(key("return"));
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("puts the Bedrock sign-in back in use with no browser approval", async () => {
    store({ anthropic: subscription, anthropicBedrock: identityCenter });
    const { panel } = open();
    expect(rows(panel)[0]).toBe("❯ 1. Anthropic · OAuth · in use");
    panel.handleKey(digit(1));
    expect(rows(panel).slice(0, 2)).toEqual([
      "❯ 1. Anthropic account fi****@example.com in use",
      "2. Amazon Bedrock · IAM Identity Center FixtureRole · 0000****0002 · eu-west-1",
    ]);
    panel.handleKey?.(digit(2));
    await settle();
    expect(stored().anthropicSignIn).toBe("bedrock");
    expect(requests).toEqual([]);
  });

  it("refuses to switch while the environment chooses the sign-in", async () => {
    store({ anthropic: subscription, anthropicBedrock: identityCenter });
    process.env.OTHERSIDE_USE_BEDROCK = "0";
    const { panel, closed } = open();
    panel.handleKey(digit(1));
    panel.handleKey?.(digit(2));
    await settle();
    expect(text(panel)).toContain("OTHERSIDE_USE_BEDROCK chooses the Anthropic sign-in");
    expect(stored().anthropicSignIn).toBeUndefined();
    expect(closed).not.toHaveBeenCalled();
  });
});

describe("Amazon Bedrock forms opened again", () => {
  it("start from the stored start URL and regions, never a secret", async () => {
    store({ anthropicBedrock: identityCenter, anthropicSignIn: "bedrock" });
    const { panel } = open();
    panel.handleKey(digit(1));
    panel.handleKey?.(digit(4));
    panel.handleKey?.(digit(1));
    await settle();
    const form = text(panel);
    expect(form).toContain("https://d-0000000000.awsapps.com/start");
    expect(form).toContain("eu-central-1");
    expect(form).toContain("eu-west-1");
    expect(form).not.toContain("fixture-client-secret");
    expect(form).not.toContain("000000000002");
  });

  it("start the key forms from the stored region", async () => {
    store({ anthropicBedrock: identityCenter });
    const { panel } = open();
    panel.handleKey?.(digit(4));
    panel.handleKey?.(digit(2));
    await settle();
    panel.handleKey?.(paste("fixture-bedrock-key-0000"));
    panel.handleKey?.(key("return"));
    expect(text(panel)).toContain("eu-west-1");
  });
});
