import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERRUPTED_FEEDBACK } from "@/engine/queue/runtime/interruption-text.ts";
import { USER_REJECTED_TOOL_RESULT } from "@/engine/queue/runtime/rejection-text.ts";
import { makeTuiObserverDeps } from "@/engine/queue/turn/__tests__/tui-observer-deps.ts";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { formatToolInput } from "@/engine/session/transcript/record-format.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { ask, clear as clearPermissionQueue } from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const WIDTH = 100;
const CALLS = [
  { id: "first", name: "Bash", input: { command: "touch a.txt" } },
  { id: "second", name: "Bash", input: { command: "touch b.txt" } },
] as const;

beforeAll(() => {
  registerAllBuiltins();
});

afterEach(() => {
  clearPermissionQueue();
});

/** The real turn view over a transcript the test reads back, drawn the way the screen draws it. */
function turnView() {
  const root = mkdtempSync(join(tmpdir(), "declined-batch-rows-"));
  const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  const session = new Session("declined-batch-rows", root);
  let entries: readonly TranscriptEntry[] = [{ id: "u", kind: "user", text: "<request>" }];
  const route = { provider: "anthropic", model: "claude-sonnet-5" };
  const handle = makeTuiTurnObserver(
    makeTuiObserverDeps(
      {
        session,
        broker: { read: () => route } as unknown as BrokerHandle,
        turnState: route as ReturnType<BrokerHandle["read"]>,
      },
      {
        setTranscript: (update) => {
          entries = typeof update === "function" ? update([...entries]) : update;
        },
        getTranscriptEntries: () => entries,
        agentBlockText: (_name, _id, input) => formatToolInput(input),
      },
    ),
  );
  const screen = new StringViewTranscript();
  const rows = (): string[] => {
    screen.setEntries(mapTranscriptEntries(entries));
    return screen.render(WIDTH).map((line) => stripAnsi(line).trimEnd());
  };
  const dispose = (): void => {
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(root);
  };
  return { handle, session, rows, screen, dispose };
}

describe("the rows of a response whose first call waits at its prompt", () => {
  it("show every call waiting in call order, then each declined call as interrupted", async () => {
    const view = turnView();
    const { observer } = view.handle;
    try {
      // The response streams both calls and ends; the turn commits it to the conversation.
      for (const call of CALLS)
        await observer.tool_call_complete?.({ kind: "tool_call_complete", ...call });
      view.session.messages.push({
        role: "assistant",
        content: CALLS.map((call) => ({ type: "tool_use", ...call })),
      });
      await observer.turn_end?.({ kind: "turn_end", turn: 0, stopReason: "tool_calls" });
      // The first call starts and asks; the second waits behind it.
      await observer.tool_dispatch_start?.({ kind: "tool_dispatch_start", ...CALLS[0] });
      void ask({ toolName: "Bash", toolCallId: "first", argsPreview: "", rule: null });

      const waiting = view.rows();
      expect(waiting.filter((row) => row.length > 0)).toEqual([
        expect.stringContaining("<request>"),
        expect.stringMatching(/^. Bash\(touch a\.txt\)$/),
        expect.stringMatching(/ Waiting…$/),
        expect.stringMatching(/^. Bash\(touch b\.txt\)$/),
        expect.stringMatching(/ Waiting…$/),
      ]);
      // Neither waiting row has entered the document: each will still change.
      expect(view.screen.snapshotScrollback(WIDTH).join("\n")).not.toContain("Bash(");

      // The user declines the first prompt.
      clearPermissionQueue();
      await observer.tool_dispatch_complete?.({
        kind: "tool_dispatch_complete",
        ...CALLS[0],
        content: USER_REJECTED_TOOL_RESULT,
        isError: true,
      });
      await observer.tool_dispatch_skipped?.({
        kind: "tool_dispatch_skipped",
        ...CALLS[1],
        content: USER_REJECTED_TOOL_RESULT,
      });

      const declined = view.rows();
      expect(declined.filter((row) => row.length > 0)).toEqual([
        expect.stringContaining("<request>"),
        expect.stringMatching(/^. Bash\(touch a\.txt\)$/),
        expect.stringContaining(INTERRUPTED_FEEDBACK),
        expect.stringMatching(/^. Bash\(touch b\.txt\)$/),
        expect.stringContaining(INTERRUPTED_FEEDBACK),
      ]);
    } finally {
      view.dispose();
    }
  });
});
