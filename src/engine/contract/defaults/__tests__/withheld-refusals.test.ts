import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCompletionNotification,
  buildWorkflowSummary,
  escapeXml,
} from "@/engine/background/tasks/notification.ts";
import { buildProvider } from "@/engine/contract/build.ts";
import {
  _resetWithheldRefusalsForTests,
  DECLINED_REQUEST_TEXT,
  WITHHELD_REFUSAL_TEXT,
  withholdRefusal,
} from "@/engine/contract/defaults/withheld-refusals.ts";
import { resolveProviderError } from "@/engine/providers/_shared/provider-error.ts";
import { config as anthropicConfig } from "@/engine/providers/anthropic/config.ts";
import { streamWithRetry } from "@/engine/transport/retry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const REFUSAL = "Synthetic notice <flagged> & withheld: see https://example.invalid/review.";

const capture = buildProvider({
  ...anthropicConfig,
  translateRequest: (_ctx, messages) => messages,
});

const ctx = {
  provider: "anthropic",
  model: "fixture",
  sessionId: "withheld-refusals",
  cwd: "/workspace/project",
  effort: null,
  permissionMode: "default",
} as RequestContext;

function requestMessages(messages: Message[]): Message[] {
  return capture.translateRequest(ctx, messages, []) as Message[];
}

function conversationCarrying(wording: string): Message[] {
  return [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `<task-notification>\n<status>failed</status>\n<summary>Agent "probe" failed: ${escapeXml(wording)}</summary>\n</task-notification>`,
        },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: `Earlier reply quoting ${wording}` },
        { type: "tool_use", id: "c1", name: "Agent", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "c1",
          content: JSON.stringify({ status: "failed", reason: wording }),
          is_error: true,
        },
        {
          type: "tool_result",
          tool_use_id: "c2",
          content: [{ type: "text", text: `nested ${wording}` }],
        },
      ],
    },
  ];
}

function requestText(messages: Message[]): string {
  return JSON.stringify(requestMessages(messages));
}

async function refuseThroughTransport(refusal?: string): Promise<void> {
  const provider = {
    ...capture,
    startStreamAttempt: () => ({
      events: (async function* () {
        yield { kind: "message_start" } as const;
        yield {
          kind: "message_stop",
          stop_reason: "refusal",
          ...(refusal !== undefined ? { refusal } : {}),
        } as const;
      })(),
      abort: () => {},
    }),
  };
  for await (const _event of streamWithRetry(ctx, provider, {})) {
    // drained so the stop passes the transport
  }
}

let configDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), "withheld-refusals-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  _resetWithheldRefusalsForTests();
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  _resetWithheldRefusalsForTests();
  removeScratch(configDir);
});

describe("a refusal's wording", () => {
  it("leaves a conversation without one untouched", () => {
    const messages = conversationCarrying("an ordinary failure reason");
    expect(requestMessages(messages)).toBe(messages);
  });

  it("is withheld from every request once a reply stops on it", async () => {
    expect(requestText(conversationCarrying(REFUSAL))).toContain("Synthetic notice");
    await refuseThroughTransport(REFUSAL);

    const sent = requestText(conversationCarrying(REFUSAL));
    expect(sent).not.toContain("Synthetic notice");
    expect(sent).not.toContain("example.invalid");
    expect(sent.split(WITHHELD_REFUSAL_TEXT)).toHaveLength(5);
  });

  it("is withheld when a reply stops on a refusal that names no reason", async () => {
    await refuseThroughTransport();
    const sent = requestText(conversationCarrying(DECLINED_REQUEST_TEXT));
    expect(sent).not.toContain(DECLINED_REQUEST_TEXT);
    expect(sent).toContain(WITHHELD_REFUSAL_TEXT);
  });

  it("is withheld once the provider's error is read as a safety refusal", () => {
    const message = "Synthetic policy wording for a blocked request";
    const resolved = resolveProviderError({
      provider: "codex",
      body: JSON.stringify({
        type: "response.failed",
        response: { error: { code: "cyber_policy", message } },
      }),
    });
    expect(resolved.refusal).toBe(true);

    const sent = requestText(conversationCarrying(`codex failed: ${resolved.detail}`));
    expect(sent).not.toContain(message);
    expect(sent).not.toContain("content filtered");
    expect(sent).toContain(WITHHELD_REFUSAL_TEXT);
  });

  it("is withheld from a workflow's failure notice", async () => {
    await refuseThroughTransport(REFUSAL);
    const notice = buildCompletionNotification({
      taskId: "w1",
      status: "failed",
      summary: buildWorkflowSummary("audit", "failed", { error: REFUSAL }),
      failures: [`agent 2 (refusal): ${REFUSAL}`],
    });
    expect(notice).toContain(escapeXml(REFUSAL));

    const sent = requestText([{ role: "user", content: [{ type: "text", text: notice }] }]);
    expect(sent).not.toContain("Synthetic notice");
    expect(sent).toContain("<task-id>w1</task-id>");
  });

  it("does not withhold an ordinary rejected request", () => {
    const resolved = resolveProviderError({
      provider: "codex",
      body: JSON.stringify({ error: { code: "invalid_prompt", message: "Invalid prompt shape" } }),
    });
    expect(resolved.refusal).toBeUndefined();
    expect(requestText(conversationCarrying(resolved.detail))).toContain("Invalid prompt shape");
  });

  it("stays withheld after a restart, from the recorded wording", () => {
    withholdRefusal([REFUSAL]);
    _resetWithheldRefusalsForTests();
    expect(requestText(conversationCarrying(REFUSAL))).not.toContain("Synthetic notice");
  });

  it("is withheld from records saved before refusals were recorded", () => {
    const saved =
      "Example safeguards flagged this message. If this is fine, apply here: https://example.invalid/program.";
    const sent = requestText(conversationCarrying(saved));
    expect(sent).not.toContain("safeguards");
    expect(sent).not.toContain("example.invalid");
    expect(sent).toContain(WITHHELD_REFUSAL_TEXT);
  });
});
