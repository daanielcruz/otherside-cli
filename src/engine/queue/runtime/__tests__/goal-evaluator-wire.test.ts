import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { CodexRequestMetadata } from "@/engine/providers/codex/metadata.ts";
import { buildWsFrame } from "@/engine/providers/codex/transport/ws-frames.ts";
import { wireBody } from "@/engine/providers/opencode-go/envelope.ts";
import * as providers from "@/engine/providers/registry.ts";
import { normalizeGrokBody } from "@/engine/providers/xai/normalize.ts";
import { evaluateGoal } from "@/engine/queue/runtime/goal-evaluation.ts";
import { _resetGoalsForTesting, setActiveGoal } from "@/engine/queue/state.ts";
import { Session } from "@/engine/session/record/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

const SESSION_ID = "goal-evaluator-wire";
let root = "";
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "goal-evaluator-wire-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  registerAllProviders();
  _resetGoalsForTesting();
});

afterEach(() => {
  registerAllProviders();
  _resetGoalsForTesting();
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

/** The body one goal check hands the provider of a session on this route. */
async function evaluatorBody(
  provider: ProviderId,
  model: string,
): Promise<Record<string, unknown>> {
  let captured: unknown;
  providers.register({
    ...providers.get(provider),
    startStreamAttempt(_ctx, body) {
      captured = body;
      return {
        events: (async function* () {
          yield { kind: "text_delta", text: '{"ok":false,"reason":"work remains"}' };
          yield { kind: "message_stop", stop_reason: "stop" };
        })(),
        abort() {},
      };
    },
  });
  const session = new Session(SESSION_ID, root);
  session.messages.push({ role: "user", content: [{ type: "text", text: "Fix the tests." }] });
  setActiveGoal(SESSION_ID, "all tests pass");
  const check = evaluateGoal({
    session,
    config: {} as never,
    ctx: {
      provider,
      model,
      sessionId: SESSION_ID,
      cwd: root,
      agentic: true,
      effort: "high",
      permissionMode: "default",
    },
    cancelled: () => false,
  });
  for await (const _event of check) {
    // Only the request matters here.
  }
  if (typeof captured !== "object" || captured === null) throw new Error("no evaluator request");
  return captured as Record<string, unknown>;
}

const VERDICT_KEYS = ["ok", "reason", "impossible"];

describe("a goal check's request on each wire family", () => {
  test("xAI Responses: Grok 4.7 at low reasoning effort with the verdict schema", async () => {
    const wire = normalizeGrokBody(await evaluatorBody("xai", "grok-4.6")) as {
      model?: string;
      reasoning?: { effort?: string };
      text?: { format?: { type?: string; schema?: { required?: string[] } } };
      tools?: unknown[];
    };
    expect(wire.model).toBe("grok-4.7");
    expect(wire.reasoning?.effort).toBe("low");
    expect(wire.text?.format?.type).toBe("json_schema");
    expect(wire.text?.format?.schema?.required).toEqual(["ok", "reason"]);
    expect(wire.tools ?? []).toEqual([]);
  });

  test("Codex Responses: the cheap model at high effort, the strict schema ending on the reason", async () => {
    const body = await evaluatorBody("codex", "gpt-6.2-sol");
    const frame = buildWsFrame(body, { clientMetadata: {} } as unknown as CodexRequestMetadata) as {
      model?: string;
      reasoning?: { effort?: string } | null;
      text?: { format?: { strict?: boolean; schema?: { properties?: object } } };
    };
    expect(frame.model).toBe("gpt-6-luna");
    expect(frame.reasoning?.effort).toBe("high");
    expect(frame.text?.format?.strict).toBe(true);
    expect(Object.keys(frame.text?.format?.schema?.properties ?? {})).toEqual([
      "ok",
      "impossible",
      "reason",
    ]);
  });

  test("Anthropic Messages: the cheap model with structured output and no tools", async () => {
    const body = (await evaluatorBody("anthropic", "claude-opus-5-5")) as {
      model?: string;
      tools?: unknown[];
      output_config?: {
        effort?: string;
        format?: { type?: string; schema?: { properties?: object } };
      };
    };
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.tools).toEqual([]);
    expect(body.output_config?.effort).toBeUndefined();
    expect(body.output_config?.format?.type).toBe("json_schema");
    expect(Object.keys(body.output_config?.format?.schema?.properties ?? {})).toEqual(VERDICT_KEYS);
  });

  test("Gemini: the cheap model with a JSON response schema", async () => {
    const body = (await evaluatorBody("antigravity", "gemini-4-carbon")) as {
      generationConfig?: { responseMimeType?: string; responseSchema?: { required?: string[] } };
      tools?: unknown[];
    };
    expect(body.generationConfig?.responseMimeType).toBe("application/json");
    expect(body.generationConfig?.responseSchema?.required).toEqual(["ok", "reason"]);
    expect(body.tools).toEqual([]);
  });

  test("OpenAI-compatible chat: the cheap model asked for no effort, only chat fields sent", async () => {
    const wire = wireBody(await evaluatorBody("opencode-go", "kimi-k3.1-pro")) as unknown as Record<
      string,
      unknown
    >;
    expect(wire.model).toBe("hy4-flash");
    expect(wire.reasoning_effort).toBeUndefined();
    expect(wire.tools).toBeUndefined();
    expect(wire.thinking).toBeUndefined();
    expect(wire.output_config).toBeUndefined();
  });
});
