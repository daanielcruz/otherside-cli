import { describe, expect, it } from "bun:test";
import { PROVIDERS } from "@/engine/providers/bootstrap.ts";

const EXPECTED_PROVIDER_IDS = [
  "anthropic",
  "openai",
  "codex",
  "xai",
  "kimi",
  "zai",
  "deepseek",
  "minimax",
  "antigravity",
  "opencode-go",
  "google-cloud",
  "aws-bedrock",
] as const;

describe("provider roster", () => {
  it("registers exactly the supported provider ids", () => {
    const ids = PROVIDERS.map((provider) => provider.config.provider.id).sort();
    expect(ids).toEqual([...EXPECTED_PROVIDER_IDS].sort());
  });
});
