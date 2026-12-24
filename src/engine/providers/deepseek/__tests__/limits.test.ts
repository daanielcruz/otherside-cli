import { describe, expect, it } from "bun:test";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { MODELS } from "../config.ts";
import { translateRequestDeepseek } from "../translate.ts";

const ctx: RequestContext = {
  provider: "deepseek",
  model: "deepseek-flash",
  effort: null,
  permissionMode: "default",
  sessionId: "deepseek-limits",
  cwd: "/workspace",
  agentic: true,
};

const MODEL_IDS = ["deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash"];

describe("DeepSeek token limits", () => {
  it.each(MODEL_IDS)("compacts %s at 768 Ki tokens", (model) => {
    expect(MODELS.find((entry) => entry.id === model)?.autoCompactTokenLimit).toBe(786_432);
  });

  it.each(MODEL_IDS)("allows 384 Ki output tokens on %s and its 1m route", (model) => {
    for (const suffix of ["", "[1m]"]) {
      expect(
        translateRequestDeepseek({ ...ctx, model: `${model}${suffix}` }, [], []),
      ).toHaveProperty("max_tokens", 393_216);
    }
  });

  it("does not apply catalog output limits to an unknown model", () => {
    expect(translateRequestDeepseek({ ...ctx, model: "deepseek-custom" }, [], [])).toHaveProperty(
      "max_tokens",
      32_000,
    );
  });
});
