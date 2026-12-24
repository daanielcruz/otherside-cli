import { beforeAll, describe, expect, it } from "bun:test";
import { signInForms, signInMethods } from "@/engine/accounts/login.ts";
import { isVisionCapable } from "@/engine/model/facts/capabilities.ts";
import { cheapestModel, strongestModel } from "@/engine/model/facts/cheapest-strongest.ts";
import { goalEvaluatorRoute } from "@/engine/model/facts/goal-evaluator.ts";
import { resolveProviderError } from "@/engine/providers/_shared/provider-error.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import { usageErrorText } from "@/engine/session/usage/usage-error-text.ts";

beforeAll(() => {
  bootstrapLlmApiRegistry();
});

describe("OpenCode Go error classification rules", () => {
  it("treats HTTP 403 'Endpoint is unavailable' (JSON or plain text) as a retryable server error, never auth", () => {
    const jsonErr = resolveProviderError({
      provider: "opencode-go",
      model: "kimi-k3.1-pro",
      status: 403,
      body: JSON.stringify({ error: { message: "Endpoint is unavailable" } }),
    });
    expect(jsonErr.class).toBe("server");
    expect(jsonErr.retryable).toBe(true);
    expect(jsonErr.failure).toBe("transient");

    const textErr = resolveProviderError({
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      status: 403,
      body: "Endpoint is unavailable",
    });
    expect(textErr.class).toBe("server");
    expect(textErr.retryable).toBe(true);
    expect(textErr.failure).toBe("transient");
  });

  it("surfaces a clear Global privacy hint for Account.RegionUnavailable", () => {
    const err = resolveProviderError({
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      status: 403,
      body: JSON.stringify({
        name: "Account.RegionUnavailable",
        message: "Region unavailable for model deepseek-v4.1-flash",
      }),
    });
    expect(err.class).toBe("invalid_request");
    expect(err.failure).toBe("model_unavailable");
    expect(err.retryable).toBe(false);
    expect(err.detail).toContain("Settings > Privacy > Regions > Global");
    expect(err.detail).toContain("OpenCode Console");
  });

  it("surfaces a clear Go subscription message for EntitlementError", () => {
    const err = resolveProviderError({
      provider: "opencode-go",
      model: "kimi-k3.1-pro",
      status: 403,
      body: JSON.stringify({
        error: { type: "EntitlementError", message: "Workspace has no Go subscription" },
      }),
    });
    expect(err.class).toBe("auth");
    expect(err.retryable).toBe(false);
    expect(err.detail).toContain("active OpenCode Go subscription");
  });

  it("formats /usage error messages cleanly for 401 and 403", () => {
    expect(usageErrorText("opencode-go", "HTTP 401: Unauthorized")).toContain("/login opencode-go");
    expect(usageErrorText("opencode-go", "HTTP 403: EntitlementError")).toContain(
      "active OpenCode Go subscription",
    );
  });
});

describe("OpenCode Go catalog & routing facts", () => {
  it("exposes expected cheapest, strongest, goal evaluator, vision, and sign-in metadata", () => {
    expect(cheapestModel("opencode-go")).toBe("hy4-flash");
    expect(strongestModel("opencode-go")).toBe("kimi-k3.1-pro");
    expect(goalEvaluatorRoute({ provider: "opencode-go", model: "kimi-k3.1-pro" })).toEqual({
      provider: "opencode-go",
      model: "hy4-flash",
      effort: null,
    });

    expect(isVisionCapable("opencode-go", "kimi-k3.1-pro")).toBe(true);
    expect(isVisionCapable("opencode-go", "deepseek-v4.1-flash")).toBe(true);
    expect(isVisionCapable("opencode-go", "deepseek-v4-pro")).toBe(false);
    expect(isVisionCapable("opencode-go", "glm-5.3")).toBe(false);

    expect(signInMethods("opencode-go")).toEqual(["oauth", "api_key"]);
    expect(signInForms("opencode-go").map((f) => f.method)).toEqual(["api_key"]);
  });
});
