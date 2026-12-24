import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { loadCorpus } from "@/engine/corpus.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { assembleProviderTurn } from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { type DemoHome, installDemo, openDemoHome } from "./demo-plugin-fixture.ts";

const SAVED_TOOL = "mcp__plugin_demo_acme_files__ping";

interface WireBody {
  tools: { name: string }[];
  messages: { role: string; content: { type: string; name?: string; tool_use_id?: string }[] }[];
}

let home: DemoHome;

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(() => {
  home = openDemoHome();
});

afterEach(() => {
  home.close();
});

function resumedHistory(): Message[] {
  return [
    { role: "user", content: [{ type: "text", text: "ping the files server" }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_saved", name: SAVED_TOOL, input: {} }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_saved", content: "pong" }],
    },
    { role: "user", content: [{ type: "text", text: "and again" }] },
  ];
}

describe("a resumed session that called a plugin tool by its saved name", () => {
  it("sends the past call as it was, and offers no tool under the saved name", () => {
    installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
    loadCorpus({ cwd: home.project });
    const provider = providers.get("anthropic");
    const ctx: RequestContext = {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: null,
      permissionMode: "default",
      sessionId: "sess-fixture",
      cwd: home.project,
      agentic: true,
    };
    const turn = assembleProviderTurn({
      ctx,
      provider,
      messages: resumedHistory(),
      injections: makeQueue(),
      config: { ...DEFAULT_CONFIG, multiProvider: false },
      currentDate: "2026-01-01",
    });
    const body = provider.translateRequest(ctx, turn.messages, turn.tools) as WireBody;

    const blocks = body.messages.flatMap((message) => message.content);
    expect(blocks.find((block) => block.type === "tool_use")?.name).toBe(SAVED_TOOL);
    expect(blocks.find((block) => block.type === "tool_result")?.tool_use_id).toBe("toolu_saved");
    expect(body.tools.map((tool) => tool.name)).not.toContain(SAVED_TOOL);
  });
});
