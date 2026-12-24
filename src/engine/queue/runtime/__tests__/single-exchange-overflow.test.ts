import { expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { estimateConversationTokens } from "@/engine/session/compact/token-count.ts";
import { Session } from "@/engine/session/record/state.ts";
import { getAssembledTurn } from "@/engine/translator/assembled.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import { turnEvents, turnHost } from "./turn-fixture.ts";

registerAllProviders();
for (const largeConversation of [false, true, "local"] as const) {
  it(`does not summarize an uncompactable exchange whose ${largeConversation === "local" ? "locally measured input" : largeConversation ? "conversation" : "harness"} is oversized`, async () => {
    const root = mkdtempSync(join(tmpdir(), "single-exchange-"));
    const saved = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = root;
    const previous = providers.get("anthropic");
    let calls = 0;
    providers.register({
      ...previous,
      startStreamAttempt: () => {
        calls += 1;
        throw new ProviderHttpError({
          provider: "anthropic",
          status: 400,
          body: '{"error":{"type":"invalid_request_error","message":"prompt is too long: 250000 tokens > 200000 maximum"}}',
        });
      },
    });
    try {
      const host = turnHost("single-exchange", { cwd: root });
      host.deps.session = new Session("single-exchange", root);
      const broker = host.deps.broker.read();
      host.deps.broker.read = () => ({
        ...broker,
        provider: "anthropic",
        model: "claude-opus-5-5",
      });
      host.deps.config = { ...DEFAULT_CONFIG, memoryRecall: false };
      const events = await turnEvents(
        host,
        largeConversation === "local"
          ? "x".repeat(4_200_000)
          : largeConversation
            ? "x".repeat(850_000)
            : "a short prompt",
      );
      expect(calls).toBe(largeConversation === "local" ? 0 : 1);
      const errors = events.filter((ev) => ev.kind === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ meta: { providerContext: { failure: "context_full" } } });
      const text = JSON.stringify(errors);
      if (largeConversation === false) {
        const assembled = getAssembledTurn(host.deps.session.id);
        if (!assembled) throw new Error("Missing request assembly");
        const composed = previous
          .composeMessages(
            assembled.harness,
            host.deps.session.messages,
            makeRequestContext(host.deps),
          )
          .slice(1);
        expect(text).toContain(`only ~${estimateConversationTokens(composed)} tokens`);
      }
      expect(text).toContain(largeConversation === "local" ? "single exchange" : "single-exchange");
      expect(text).toContain(
        largeConversation === "local"
          ? "cannot be compacted"
          : largeConversation
            ? "start with less content"
            : "reduce attached files/tools",
      );
      if (largeConversation !== "local") expect(text).toContain("250000");
      expect(events.some((ev) => ev.kind === "compact_start")).toBe(false);
    } finally {
      providers.register(previous);
      if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = saved;
      removeScratch(root);
    }
  });
}
