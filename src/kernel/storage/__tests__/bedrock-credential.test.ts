import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  hasConfiguredProviderCredential,
  resolveBedrockCredential,
} from "@/kernel/storage/credentials.ts";

const ENVIRONMENT_KEYS = [
  "OTHERSIDE_USE_BEDROCK",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;
const storedKey = { apiKey: "fixture-stored-bedrock-key", region: "eu-west-1" };

describe("Bedrock credential resolution", () => {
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

  it("uses the stored key with its own region", () => {
    process.env.AWS_REGION = "us-west-2";
    expect(resolveBedrockCredential(storedKey)).toEqual(storedKey);
  });

  it("prefers the environment key over the stored one", () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "fixture-environment-bedrock-key";
    process.env.AWS_REGION = "ap-southeast-2";
    expect(resolveBedrockCredential(storedKey)).toEqual({
      apiKey: "fixture-environment-bedrock-key",
      region: "ap-southeast-2",
    });
  });

  it("takes the environment key's region from AWS_REGION, then AWS_DEFAULT_REGION, then us-east-1", () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "fixture-environment-bedrock-key";
    expect(resolveBedrockCredential(null)?.region).toBe("us-east-1");
    process.env.AWS_DEFAULT_REGION = "eu-central-1";
    expect(resolveBedrockCredential(null)?.region).toBe("eu-central-1");
    process.env.AWS_REGION = "us-west-2";
    expect(resolveBedrockCredential(null)?.region).toBe("us-west-2");
  });

  it("treats a blank environment key or a blank stored key as absent", () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "  ";
    expect(resolveBedrockCredential({ apiKey: " ", region: "us-east-1" })).toBeNull();
  });

  it("reports the Bedrock sign-in configured from either source", () => {
    const selected = { anthropicSignIn: "bedrock" } as const;
    expect(hasConfiguredProviderCredential(selected, "anthropic")).toBe(false);
    expect(
      hasConfiguredProviderCredential({ ...selected, anthropicBedrock: storedKey }, "anthropic"),
    ).toBe(true);
    process.env.AWS_BEARER_TOKEN_BEDROCK = "fixture-environment-bedrock-key";
    expect(hasConfiguredProviderCredential(selected, "anthropic")).toBe(true);
  });

  it("uses the generic AWS key variables only when nothing Bedrock-specific is set", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIAFIXTUREFIXTURE00";
    process.env.AWS_SECRET_ACCESS_KEY = "fixturesecretfixturesecretfixturesecret00";
    process.env.AWS_SESSION_TOKEN = "fixture-session-token";
    process.env.AWS_REGION = "eu-north-1";
    expect(resolveBedrockCredential(storedKey)).toEqual(storedKey);
    expect(resolveBedrockCredential(null)).toEqual({
      accessKeyId: "AKIAFIXTUREFIXTURE00",
      secretAccessKey: "fixturesecretfixturesecretfixturesecret00",
      sessionToken: "fixture-session-token",
      region: "eu-north-1",
    });
    process.env.AWS_BEARER_TOKEN_BEDROCK = "fixture-environment-bedrock-key";
    expect(resolveBedrockCredential(storedKey)).toEqual({
      apiKey: "fixture-environment-bedrock-key",
      region: "eu-north-1",
    });
  });

  it("needs both halves of an access key, stored or in the environment", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIAFIXTUREFIXTURE00";
    expect(resolveBedrockCredential(null)).toBeNull();
    const halfStored = {
      accessKeyId: "AKIAFIXTUREFIXTURE00",
      secretAccessKey: " ",
      region: "us-east-1",
    };
    expect(
      hasConfiguredProviderCredential(
        { anthropicSignIn: "bedrock", anthropicBedrock: halfStored },
        "anthropic",
      ),
    ).toBe(false);
    const stored = { ...halfStored, secretAccessKey: "fixturesecretfixturesecretfixturesecret00" };
    expect(resolveBedrockCredential(stored)).toEqual(stored);
  });
});
