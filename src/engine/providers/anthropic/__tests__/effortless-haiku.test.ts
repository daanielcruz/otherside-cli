import { describe, expect, it } from "bun:test";
import { fingerprint } from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { translateRequestAnthropic } from "@/engine/providers/anthropic/translate.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

registerAllProviders();

const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }];

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5",
    effort: null,
    permissionMode: "default",
    sessionId: "effortless-haiku-test",
    cwd: "/tmp",
    agentic: true,
    ...overrides,
  };
}

describe("Anthropic effortless haiku envelope", () => {
  it("drops adaptive thinking, context management and effort for a pinned pre-5.5 haiku", () => {
    const ctx = context({ model: "claude-haiku-4-5" });
    const body = translateRequestAnthropic(ctx, messages, []) as Record<string, unknown>;
    expect(body.model).toBe("claude-haiku-4-5-20251001");
    expect(body.thinking).toBeUndefined();
    expect(body.context_management).toBeUndefined();
    expect(body.output_config).toBeUndefined();
    expect(fingerprint(ctx, body).betaHeaders).not.toContain("effort-2026-11-24");
  });
});
