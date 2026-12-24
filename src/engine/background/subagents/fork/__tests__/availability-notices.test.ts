import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@/engine/contract/types.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { loadSubagentTranscript } from "@/engine/session/transcript/subagent-transcript.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as tools from "@/engine/tools/registry.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { runForkLoopInContext } from "../loop-runner.ts";
import type { ForkSpec } from "../types.ts";

const LANTERN = "mcp__lantern__lantern_lookup";
const REPLY =
  "The fictional harbor survey is complete: every beacon was checked, each reading was recorded and the summary is ready for review.";
const original = (): Provider => providers.get("codex");

let root = "";
let saved: Provider;

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fork-availability-"));
  saved = original();
});

afterEach(async () => {
  providers.register(saved);
  tools.unregister(LANTERN);
  await rm(root, { recursive: true, force: true });
});

function registerLantern(): void {
  tools.register({
    schema: {
      name: LANTERN,
      description: "Looks up a fictional lantern.",
      inputSchema: { type: "object", properties: {} },
    },
    run: async (call) => ({ tool_use_id: call.id, content: "lit" }),
  });
}

/**
 * Codex with a scripted stream: each request's messages are kept, the first
 * reply calls a tool, the second answers.
 */
function scriptedCodex(onFirstReply: () => void): { requests: Message[][] } {
  const requests: Message[][] = [];
  const base = original();
  providers.register({
    ...base,
    translateRequest: (_ctx, messages) => {
      requests.push(structuredClone(messages));
      return { request: requests.length };
    },
    startStreamAttempt: (_ctx, body) => {
      const call = (body as { request: number }).request;
      const events: ProviderEvent[] =
        call === 1
          ? [
              { kind: "message_start", id: "msg-1" },
              {
                kind: "tool_call_complete",
                id: "call-1",
                name: "Read",
                input: { file_path: "/nonexistent/fixture.txt" },
              },
              { kind: "message_stop", stop_reason: "tool_calls" },
            ]
          : [
              { kind: "message_start", id: `msg-${call}` },
              { kind: "text_delta", text: REPLY },
              { kind: "message_stop", stop_reason: "stop" },
            ];
      if (call === 1) onFirstReply();
      return {
        events: (async function* () {
          yield* events;
        })(),
        abort: () => {},
      };
    },
  });
  return { requests };
}

function forkSpec(): ForkSpec {
  const ctx: RequestContext = {
    provider: "codex",
    model: "gpt-6.1-terra",
    effort: null,
    permissionMode: "yolo",
    sessionId: "fork-availability-session",
    cwd: root,
  };
  return {
    ctx,
    name: "surveyor",
    body: "Survey the fictional harbor.",
    allowSet: null,
    prompt: "Survey the harbor.",
  };
}

function textOf(messages: readonly Message[]): string {
  return messages
    .flatMap((message) => message.content)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

describe("an agent's availability notices", () => {
  test("its first request announces its own set at the end of its opening turn", async () => {
    const { requests } = scriptedCodex(() => {});
    const spec = forkSpec();
    await runForkLoopInContext(spec, "fork-availability-opening", spec.ctx);

    const opening = requests[0]!;
    const last = opening.at(-1)!;
    expect(last.role).toBe("user");
    expect(textOf([last])).toContain("Survey the harbor.");
    expect(textOf([last])).toContain(
      "The following deferred tools are now available via ToolSearch.",
    );
    expect(textOf([last])).toContain("WebFetch");
    // A tool an agent can never call is never announced to it.
    expect(textOf(opening)).not.toContain("WaitForMcpServers");
    expect(textOf(opening)).not.toContain("MCP servers are still connecting");
  });

  test("an unchanged set adds nothing, and a server tool that arrives is one notice at the end", async () => {
    const { requests } = scriptedCodex(registerLantern);
    const spec = forkSpec();
    await runForkLoopInContext(spec, "fork-availability-change", spec.ctx);

    const [first, second] = requests;
    expect(second!.slice(0, first!.length)).toEqual(first!);
    const added = second!.slice(first!.length);
    expect(textOf(added).split(LANTERN)).toHaveLength(2);
    expect(textOf(added)).not.toContain("WebFetch");
    expect(added.at(-1)!.content.at(-1)).toMatchObject({ reminder_type: "availability_notice" });
  });

  test("its notices are recorded where a resume puts them back", async () => {
    const { requests } = scriptedCodex(registerLantern);
    const spec = forkSpec();
    await runForkLoopInContext(spec, "fork-availability-resume", spec.ctx);

    const records = await loadSubagentTranscript({
      cwd: root,
      sessionId: spec.ctx.sessionId,
      forkId: "fork-availability-resume",
    });
    const notices = records.filter(
      (record) => record.type === "attachment" && record.attachment.type === "availability_notice",
    );
    expect(notices).toHaveLength(2);
    const resumed = textOf(sessionRecordsToMessages(records));
    const sent = textOf(requests[1]!);
    for (const notice of ["WebFetch", LANTERN]) {
      expect(resumed.split(notice)).toHaveLength(sent.split(notice).length);
    }
  });
});
