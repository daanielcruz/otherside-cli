import { describe, expect, test } from "bun:test";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { createPromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";

function makeRig(config: UserConfig) {
  let entries: readonly TranscriptEntry[] = [];
  const gate = createPromptHookGate({
    currentConfig: () => config,
    setTranscript: (write) => {
      entries = typeof write === "function" ? write(entries) : write;
    },
  });
  return { gate, transcript: () => entries };
}

const withHook = (command: string): UserConfig =>
  ({ hooks: { userPromptSubmit: [{ matcher: "", command }] } }) as UserConfig;

describe("prompt hook gate", () => {
  for (const command of ["exit 1", "exec /bin/sleep 2"]) {
    test(`delivers and warns on non-blocking hook failure: ${command}`, async () => {
      const { gate, transcript } = makeRig({
        ...withHook(command),
        hooks: { userPromptSubmit: [{ matcher: "", command, timeout: 0.02 }] },
      });
      let ran = false;
      expect(
        await gate("hello", async () => {
          ran = true;
        }),
      ).toBe(true);
      expect(ran).toBe(true);
      expect(transcript()).toHaveLength(1);
      expect(transcript()[0]?.text).toStartWith("UserPromptSubmit hook");
    });
  }
  for (const output of [
    '{"decision":"block","reason":"no"}',
    '{"continue":false,"stopReason":"no"}',
  ]) {
    test(`respects an explicit JSON block: ${output}`, async () => {
      const { gate } = makeRig(withHook(`printf '%s' '${output}'`));
      let ran = false;
      expect(
        await gate("hello", async () => {
          ran = true;
        }),
      ).toBe(false);
      expect(ran).toBe(false);
    });
  }
  test("a blocking hook keeps the prompt from running and surfaces the reason", async () => {
    const { gate, transcript } = makeRig(withHook("echo 'nope' >&2; exit 2"));
    let ran = false;
    const dispatched = await gate("hello", async () => {
      ran = true;
    });
    expect(dispatched).toBe(false);
    expect(ran).toBe(false);
    const lines = transcript();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toStartWith("prompt blocked by hook:");
  });

  test("a passing hook hands its additional context to the turn", async () => {
    const { gate, transcript } = makeRig(
      withHook(`printf '%s' '{"additionalContext":"ctx-from-hook"}'`),
    );
    let seen: readonly string[] = [];
    const dispatched = await gate("hello", async (additionalContext) => {
      seen = additionalContext;
    });
    expect(dispatched).toBe(true);
    expect([...seen]).toEqual(["ctx-from-hook"]);
    expect(transcript()).toHaveLength(0);
  });

  test("runs the hooks of the config in force when the prompt is sent", async () => {
    let config = {} as UserConfig;
    let entries: readonly TranscriptEntry[] = [];
    const gate = createPromptHookGate({
      currentConfig: () => config,
      setTranscript: (write) => {
        entries = typeof write === "function" ? write(entries) : write;
      },
    });
    // A directory move replaces the config after the gate exists.
    config = withHook("echo 'moved project blocks' >&2; exit 2");
    const dispatched = await gate("hello", async () => {});
    expect(dispatched).toBe(false);
    // Read at startup, the config had no hooks and the prompt would have gone through.
    expect(entries[0]?.text).toStartWith("prompt blocked by hook:");
  });

  test("no configured hooks leaves the path untouched", async () => {
    const { gate, transcript } = makeRig({} as UserConfig);
    let ran = false;
    const dispatched = await gate("hello", async () => {
      ran = true;
    });
    expect(dispatched).toBe(true);
    expect(ran).toBe(true);
    expect(transcript()).toHaveLength(0);
  });
});
