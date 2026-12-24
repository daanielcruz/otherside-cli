import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetWithheldRefusalsForTests } from "@/engine/contract/defaults/withheld-refusals.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { translateResponseAntigravity } from "@/engine/providers/antigravity/translate.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { _resetGoalInterruptionsForTesting } from "@/engine/queue/runtime/goal-after-turn.ts";
import {
  USER_REJECTED_TOOL_RESULT,
  USER_REJECTED_WITH_FEEDBACK_PREFIX,
} from "@/engine/queue/runtime/rejection-text.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { _resetGoalsForTesting, getActiveGoal, setActiveGoal } from "@/engine/queue/state.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import {
  answer as answerPermission,
  clear as clearPermissionQueue,
  subscribe as subscribePermission,
} from "@/kernel/channels/permission.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { wrapProviderEventsWithContentIdleTimeout } from "@/kernel/std/stream/content-idle-timeout.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

registerAllBuiltins();

registerAllProviders();

type SessionMessage = { role: "user" | "assistant"; content: ContentBlock[] };

function makeHost(cwd: string, messages: SessionMessage[], queued: string[]): TurnLoopHost {
  return {
    cancelled: false,
    currentTurnId: null,
    activeAbortController: null,
    activeToolAbortControllers: new Set(),
    injections: makeQueue(),
    deps: {
      session: { id: "rejection-session", cwd, storageCwd: cwd, messages, records: [] } as never,
      broker: {
        read: () => ({
          provider: "codex",
          model: "<model>",
          effort: null,
          permissionMode: "default",
          ultracode: false,
        }),
        dispatch: () => {},
      } as never,
      config: { defaultProvider: "codex", defaultModel: "<model>", memoryRecall: false } as never,
    },
    compactState: {} as never,
    sessionAllowedToolPatterns: new Set(),
    pendingUserInputDrainer: async () =>
      queued.splice(0).map((text) => ({ text, blocks: [{ type: "text", text }] })),
    cancel: () => {},
  };
}

/** A model that writes one file, then answers in text once it hears back. */
function writingProvider(target: string, requests: string[]): Provider {
  return {
    ...providers.get("codex"),
    id: "codex",
    startStreamAttempt: (_ctx, body) => {
      requests.push(JSON.stringify(body));
      const call = requests.length;
      return {
        events: (async function* () {
          yield { kind: "message_start", id: `msg-${call}` };
          if (call === 1) {
            yield {
              kind: "tool_call_complete",
              id: "call-write",
              name: "Write",
              input: { file_path: target, content: "<content>" },
            };
          } else {
            yield { kind: "text_delta", text: "<reply>" };
          }
          yield { kind: "message_stop", stop_reason: call === 1 ? "tool_calls" : "stop" };
        })(),
        abort: () => {},
      };
    },
  };
}

function toolResultText(messages: SessionMessage[]): string | undefined {
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_result" && typeof block.content === "string") return block.content;
    }
  }
  return undefined;
}

/** Runs one turn whose Write prompt the user answers with a rejection. */
async function runRejectedTurn(feedback: string | undefined, queued: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "turn-rejection-"));
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  const target = join(cwd, "<file>.txt");
  const requests: string[] = [];
  const messages: SessionMessage[] = [];
  const host = makeHost(cwd, messages, queued);
  const previousProvider = providers.get("codex");
  providers.register(writingProvider(target, requests));
  const unsubscribe = subscribePermission((queue) => {
    const pending = queue[0];
    if (pending) {
      answerPermission(pending.id, {
        decision: "deny",
        updates: [],
        ...(feedback ? { feedback } : {}),
      });
    }
  });
  const spawnSync = Bun.spawnSync;
  Bun.spawnSync = (() => ({ stdout: new Uint8Array(), exitCode: 1 })) as never;
  let written = false;
  try {
    for await (const _event of runTurn(host, "<request>")) {
      // drained for its side effects on the session
    }
    written = existsSync(target);
  } finally {
    Bun.spawnSync = spawnSync;
    providers.register(previousProvider);
    unsubscribe();
    clearPermissionQueue();
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(root);
  }
  return { requests, messages, written };
}

describe("a refused provider request", () => {
  it.each([
    "prompt",
    "candidate",
  ])("surfaces a %s block once and pauses the goal without running its check or Stop hooks", async (source) => {
    const root = mkdtempSync(join(tmpdir(), "turn-prompt-block-"));
    const target = join(root, "blocked-output.txt");
    const response =
      source === "prompt"
        ? { promptFeedback: { blockReason: "SAFETY" } }
        : {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: "Write",
                        args: { file_path: target, content: "Must not be written" },
                      },
                    },
                  ],
                },
                finishReason: "MODEL_ARMOR",
              },
            ],
          };
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    const previousProvider = providers.get("antigravity");
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    setRuntimeKind("interactive");
    const host = makeHost(root, [], []);
    const route = { ...host.deps.broker.read(), provider: "antigravity", model: "gemini-4-carbon" };
    host.deps.broker = { read: () => route, dispatch: () => {} } as never;
    host.deps.config = {
      defaultProvider: route.provider,
      defaultModel: route.model,
      memoryRecall: false,
      hooks: { stop: [{ type: "prompt", prompt: "Check the task" }] },
    } as never;
    setActiveGoal(host.deps.session.id, "Finish the task");
    let attempts = 0;
    providers.register({
      ...previousProvider,
      startStreamAttempt: () => {
        attempts += 1;
        if (attempts > 1) throw new Error("A blocked request must not be sent again");
        async function* sse(): AsyncIterable<Uint8Array> {
          yield Buffer.from(`data: ${JSON.stringify({ response })}\n\n`);
        }
        return {
          events: wrapProviderEventsWithContentIdleTimeout(translateResponseAntigravity(sse())),
          abort: () => {},
        };
      },
    });
    const events: AgentEvent[] = [];
    try {
      for await (const event of runTurn(host, "A request")) events.push(event);
      expect(attempts).toBe(1);
      expect(existsSync(target)).toBe(false);
      expect(events.filter((event) => event.kind === "error")).toMatchObject([
        {
          meta: {
            title: "Request refused",
            retryable: false,
            providerContext: { failure: "rejected" },
          },
        },
      ]);
      expect(events).toContainEqual({
        kind: "turn_notice",
        text: "Goal paused · the API rejected the last request · send a message to continue, or run /goal clear",
        level: "notice",
      });
      expect(getActiveGoal(host.deps.session.id)?.iterations).toBe(0);
      expect(host.deps.session.messages.some((message) => message.role === "assistant")).toBe(
        false,
      );
      expect(emitQueue.peek()).toEqual([]);
    } finally {
      providers.register(previousProvider);
      _resetGoalsForTesting();
      _resetGoalInterruptionsForTesting();
      emitQueue._resetForTests();
      setRuntimeKind(null);
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });

  it("preserves the explanation without offering a retry or sending another request", async () => {
    const root = mkdtempSync(join(tmpdir(), "turn-refusal-"));
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    const previousProvider = providers.get("codex");
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const refusal = "The service refused this request. Details: [reasoning_extraction].";
    let attempts = 0;
    providers.register({
      ...previousProvider,
      startStreamAttempt: () => {
        attempts += 1;
        return {
          events: (async function* () {
            yield { kind: "message_start" } as const;
            yield { kind: "text_delta", text: refusal } as const;
            yield { kind: "message_stop", stop_reason: "refusal", refusal } as const;
          })(),
          abort: () => {},
        };
      },
    });
    const events: AgentEvent[] = [];
    try {
      for await (const event of runTurn(makeHost(root, [], []), "A request")) events.push(event);
      expect(attempts).toBe(1);
      expect(events.find((event) => event.kind === "error")).toMatchObject({
        error: refusal,
        meta: {
          title: "Request refused",
          summary: refusal,
          retryable: false,
          actions: [{ id: "cancel", label: "Cancel" }],
        },
      });
    } finally {
      providers.register(previousProvider);
      emitQueue._resetForTests();
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });

  it("shows the refusal to the user and sends the model only a plain failure next time", async () => {
    const root = mkdtempSync(join(tmpdir(), "turn-refusal-withheld-"));
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    const previousProvider = providers.get("codex");
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    _resetWithheldRefusalsForTests();
    const refusal = "Synthetic safety notice the user reads: https://example.invalid/apply";
    const bodies: unknown[] = [];
    let attempts = 0;
    providers.register({
      ...previousProvider,
      translateRequest: (ctx, messages, tools) => {
        const body = previousProvider.translateRequest(ctx, messages, tools);
        bodies.push(body);
        return body;
      },
      startStreamAttempt: () => {
        attempts += 1;
        const refused = attempts === 1;
        return {
          events: (async function* () {
            yield { kind: "message_start" } as const;
            yield { kind: "text_delta", text: refused ? refusal : "Done." } as const;
            yield refused
              ? ({ kind: "message_stop", stop_reason: "refusal", refusal } as const)
              : ({ kind: "message_stop", stop_reason: "stop" } as const);
          })(),
          abort: () => {},
        };
      },
    });
    const host = makeHost(root, [], []);
    const events: AgentEvent[] = [];
    try {
      for await (const event of runTurn(host, "A request")) events.push(event);
      expect(events.find((event) => event.kind === "error")).toMatchObject({ error: refusal });
      // The refusal also reaches history the model reads, as a reply quoting it.
      host.deps.session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: `The last request failed: ${refusal}` }],
      });
      for await (const _event of runTurn(host, "Another request")) {
        // drained so the next request is built
      }
      const next = JSON.stringify(bodies.at(-1));
      expect(attempts).toBe(2);
      expect(next).toContain("Another request");
      expect(next).not.toContain("Synthetic safety notice");
      expect(next).not.toContain("example.invalid");
    } finally {
      providers.register(previousProvider);
      emitQueue._resetForTests();
      _resetWithheldRefusalsForTests();
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });

  it("runs StopFailure hooks once with the refusal and no Stop hooks", async () => {
    const root = mkdtempSync(join(tmpdir(), "turn-refusal-hooks-"));
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    const previousProvider = providers.get("codex");
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const refusal = "The service refused this request.";
    const log = join(root, "hooks.log");
    const script = join(root, "record.ts");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, \`\${await Bun.stdin.text()}\\n\`);\n`,
    );
    const recordingHook = { type: "command", command: `"${process.execPath}" "${script}"` };
    const host = makeHost(root, [], []);
    host.deps.config = {
      ...host.deps.config,
      hooks: { stop: [recordingHook], stopFailure: [recordingHook] },
    } as never;
    providers.register({
      ...previousProvider,
      startStreamAttempt: () => ({
        events: (async function* () {
          yield { kind: "message_start" } as const;
          yield { kind: "text_delta", text: refusal } as const;
          yield { kind: "message_stop", stop_reason: "refusal", refusal } as const;
        })(),
        abort: () => {},
      }),
    });
    try {
      for await (const _event of runTurn(host, "A request")) {
        // drained so the turn reaches its ending
      }
      const fired = existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
      expect(fired.map((payload) => payload.hook_event_name)).toEqual(["StopFailure"]);
      expect(fired[0]).toMatchObject({
        error: "invalid_request",
        error_details: refusal,
        last_assistant_message: refusal,
      });
    } finally {
      providers.register(previousProvider);
      emitQueue._resetForTests();
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });
});

describe("a call the user rejects at its prompt", () => {
  afterEach(() => {
    emitQueue._resetForTests();
  });

  it("ends the turn without asking the model to go on", async () => {
    const { requests, messages, written } = await runRejectedTurn(undefined);

    expect(written).toBe(false);
    expect(toolResultText(messages)).toBe(USER_REJECTED_TOOL_RESULT);
    expect(requests).toHaveLength(1);
  });

  it("leaves messages typed meanwhile queued for the next turn", async () => {
    const queued = ["<queued>"];
    const { requests } = await runRejectedTurn(undefined, queued);

    expect(requests).toHaveLength(1);
    expect(queued).toEqual(["<queued>"]);
  });

  it("hands the user's directions to the model and lets the turn go on", async () => {
    const { requests, messages } = await runRejectedTurn("<directions>");

    expect(toolResultText(messages)).toBe(`${USER_REJECTED_WITH_FEEDBACK_PREFIX}<directions>`);
    expect(requests).toHaveLength(2);
  });
});
