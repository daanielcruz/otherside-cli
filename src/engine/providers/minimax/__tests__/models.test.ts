import { describe, expect, it } from "bun:test";
import { registerProviderConfig } from "@/engine/contract/registry.ts";
import {
  defaultModelForProvider,
  offeredModelId,
  pickInitialModel,
} from "@/engine/model/catalog.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { config, MODELS } from "../config.ts";
import { translateRequestMinimax } from "../translate.ts";

const ctx: RequestContext = {
  provider: "minimax",
  model: "minimax-m3",
  effort: null,
  permissionMode: "default",
  sessionId: "minimax-models",
  cwd: "/workspace",
  agentic: true,
};

const FLASH_MODEL = "minimax-m3.1-flash";
const LEGACY_FLASH_MODEL = "minimax-m3.1-flash-preview";

registerProviderConfig(config);

describe("MiniMax model contracts", () => {
  it("offers M3.1 Flash with a million-token context and all thinking depths", () => {
    expect(MODELS.find((model) => model.id === FLASH_MODEL)).toMatchObject({
      contextWindow: 1_000_000,
      supports1m: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "max",
    });
  });

  it("defaults to Flash without listing the preview id", () => {
    expect(defaultModelForProvider("minimax")).toBe(FLASH_MODEL);
    expect(MODELS.some((model) => model.id === LEGACY_FLASH_MODEL)).toBe(false);
  });

  it.each([
    LEGACY_FLASH_MODEL,
    `${LEGACY_FLASH_MODEL}[1m]`,
  ])("resolves the remembered model %s to Flash for sessions and startup", (model) => {
    expect(offeredModelId({ provider: "minimax", model })).toBe(FLASH_MODEL);
    expect(
      pickInitialModel({
        provider: "minimax",
        savedDefaultProvider: "minimax",
        savedDefaultModel: model,
      }),
    ).toBe(FLASH_MODEL);
  });

  it.each([
    FLASH_MODEL,
    LEGACY_FLASH_MODEL,
    `${LEGACY_FLASH_MODEL}[1m]`,
  ])("normalizes %s to the current Flash wire id", (model) => {
    expect(translateRequestMinimax({ ...ctx, model }, [], [])).toMatchObject({
      model: "MiniMax-M3.1-Flash",
      max_tokens: 128_000,
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
  });

  it("sends M3 with its model-specific output request limit", () => {
    expect(translateRequestMinimax(ctx, [], [])).toMatchObject({
      model: "MiniMax-M3",
      max_tokens: 128_000,
    });
  });

  it.each(["minimax-m3", FLASH_MODEL])("compacts %s at 512 Ki tokens", (modelId) => {
    expect(MODELS.find((model) => model.id === modelId)?.autoCompactTokenLimit).toBe(524_288);
  });

  it("keeps the M2.7 context and compaction limits", () => {
    expect(MODELS.find((model) => model.id === "minimax-m2.7")).toMatchObject({
      displayName: "MiniMax M2.7 (legacy)",
      contextWindow: 204_800,
      autoCompactTokenLimit: 171_800,
      onDemand: true,
      efforts: [],
    });
    expect(offeredModelId({ provider: "minimax", model: "minimax-m2.7" })).toBe("minimax-m2.7");
  });

  it("enables the provider image surface", () => {
    expect(config.featureFlags?.supportsImages).toBe(true);
  });

  it.each([
    "minimax-m3",
    FLASH_MODEL,
    LEGACY_FLASH_MODEL,
  ])("preserves native images and complete tool history for %s", (model) => {
    const image = {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png" as const, data: "fixture-image" },
    };
    const messages: Message[] = [
      { role: "user", content: [image] },
      {
        role: "assistant",
        producedBy: "minimax",
        content: [
          { type: "thinking", text: "Inspect the image." },
          {
            type: "tool_use",
            id: "read-1",
            name: "Read",
            input: { file_path: "/workspace/image.png" },
          },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: [image] }] },
    ];
    expect(translateRequestMinimax({ ...ctx, model }, messages, [])).toMatchObject({
      messages: [
        { role: "user", content: [image] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Inspect the image." },
            {
              type: "tool_use",
              id: "read-1",
              name: "Read",
              input: { file_path: "/workspace/image.png" },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "read-1", content: [image] }],
        },
      ],
    });
  });

  it.each(["minimax-m3", "minimax-m3[1m]"])("enables adaptive thinking for %s", (model) => {
    expect(translateRequestMinimax({ ...ctx, model }, [], [])).toMatchObject({
      thinking: { type: "adaptive" },
    });
  });

  it("allows M3 thinking to be turned off", () => {
    expect(translateRequestMinimax({ ...ctx, disableThinking: true }, [], [])).not.toHaveProperty(
      "thinking",
    );
  });

  it.each(["minimax-m2.7", "minimax-custom"])("does not add M3 controls to %s", (model) => {
    const body = translateRequestMinimax({ ...ctx, model, effort: "max" }, [], []);
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("output_config");
  });

  it.each([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ] as const)("sends Flash effort %s even when thinking is disabled by the caller", (effort) => {
    expect(
      translateRequestMinimax(
        { ...ctx, model: FLASH_MODEL, effort, disableThinking: true },
        [],
        [],
      ),
    ).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort } });
  });

  it.each([
    undefined,
    "disabled",
    "none",
  ])("defaults Flash effort %s to max without disabling thinking", (effort) => {
    const request = { ...ctx, model: `${FLASH_MODEL}[1m]`, effort, disableThinking: true };
    expect(translateRequestMinimax(request as unknown as RequestContext, [], [])).toMatchObject({
      model: "MiniMax-M3.1-Flash",
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
  });
});
