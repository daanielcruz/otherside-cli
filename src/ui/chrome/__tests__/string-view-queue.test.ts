import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { clear as clearInboxes, enqueue } from "@/engine/agents/inbox.ts";
import { registerMainInbox } from "@/engine/agents/main-inbox.ts";
import {
  clearAgentSteers,
  queueAgentSteer,
  resetSteerEmitThrottleForTests,
} from "@/engine/background/subagents/fork/steering.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { env } from "@/kernel/std/proc/env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { queueStore } from "@/store/queue-store/index.ts";
import { generatorActiveRef } from "@/store/turn-run/index.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewQueue } from "@/ui/chrome/string-view-queue.ts";
import { bindingFilePath, reloadBindings, resetBindingsForTests } from "@/ui/keys/binding-file.ts";
import { Color } from "@/ui/theme/theme.ts";

const STEER_FORK = "fork-queue-test";
const originalColorLevel = chalk.level;
chalk.level = 3;
const savedTerminal = env.terminal;
const environmentKeys = ["TMUX", "STY", "OTHERSIDE_CONFIG_DIR"] as const;
let savedEnvironment: NodeJS.ProcessEnv;
let bindingDirectory: string | undefined;

beforeEach(() => {
  savedEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
  delete process.env.TMUX;
  delete process.env.STY;
  env.terminal = "Apple_Terminal";
  resetBindingsForTests();
});

afterEach(() => {
  env.terminal = savedTerminal;
  for (const key of environmentKeys) {
    if (savedEnvironment[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnvironment[key];
  }
  if (bindingDirectory !== undefined) removeScratch(bindingDirectory);
  bindingDirectory = undefined;
  resetBindingsForTests();
  generatorActiveRef.current = false;
  queueStore.setState(() => ({ messages: [] }));
  clearAgentSteers(STEER_FORK);
  resetSteerEmitThrottleForTests();
  clearInboxes();
  emitQueue._resetForTests();
  chalk.level = originalColorLevel;
  chalk.level = 3;
});

function runningQueueRows(): string[] {
  generatorActiveRef.current = true;
  queueStore.setState(() => ({
    messages: [{ id: "q1", text: "beta two", expanded: "beta two" }],
  }));
  return new StringViewQueue().render(80).map((row) => stripAnsi(row).trimEnd());
}

function enqueueAgentMessages(bodies: readonly string[]): void {
  for (const body of bodies) enqueue("main", body, undefined, "worker");
}

function rebindSendNow(bindings: Record<string, string | null>): void {
  bindingDirectory = mkdtempSync(join(tmpdir(), "queue-hint-bindings-"));
  process.env.OTHERSIDE_CONFIG_DIR = bindingDirectory;
  writeFileSync(bindingFilePath(), JSON.stringify({ bindings: [{ context: "prompt", bindings }] }));
  expect(reloadBindings().problems).toEqual([]);
}

describe("StringViewQueue", () => {
  it("renders nothing when the queue is empty", () => {
    expect(new StringViewQueue().render(80)).toEqual([]);
  });

  it("previews each queued message as the user row it becomes, a blank row apart", () => {
    queueStore.setState(() => ({
      messages: [
        { id: "q1", text: "first queued", expanded: "first queued" },
        { id: "q2", text: "second queued", expanded: "second queued" },
      ],
    }));

    const rows = new StringViewQueue().render(80).map((row) => stripAnsi(row).trimEnd());

    expect(rows).toEqual(["❯ first queued", "", "❯ second queued", ""]);
  });

  it("previews a queued shell command as its shell row", () => {
    queueStore.setState(() => ({
      messages: [{ id: "q1", text: "!echo bash-ok", expanded: "!echo bash-ok" }],
    }));

    const rows = new StringViewQueue().render(80).map((row) => stripAnsi(row).trimEnd());

    expect(rows).toEqual(["! echo bash-ok", ""]);
  });

  it("wraps a long queued message whole instead of cutting it", () => {
    const text = "word ".repeat(30).trim();
    queueStore.setState(() => ({ messages: [{ id: "q1", text, expanded: text }] }));

    const rows = new StringViewQueue().render(40).map((row) => stripAnsi(row).trimEnd());

    expect(rows.length).toBeGreaterThan(2);
    expect(rows.join(" ").replace(/❯|\s+/g, " ").trim()).toBe(text);
  });

  it.each(["TMUX", "STY"])("prefers the prefix chord inside %s", (multiplexer) => {
    env.terminal = "ghostty";
    process.env[multiplexer] = "fixture";
    expect(runningQueueRows()).toEqual(["❯ beta two", "  ctrl+x ctrl+s to send now", ""]);
  });

  it.each([
    "iTerm.app",
    "kitty",
    "WezTerm",
    "ghostty",
    "WarpTerminal",
  ])("advertises ctrl+enter when %s enables extended keys", (terminal) => {
    env.terminal = terminal;
    expect(runningQueueRows()).toEqual(["❯ beta two", "  ctrl+enter to send now", ""]);
  });

  it.each([
    "Apple_Terminal",
    "vscode",
    undefined,
  ])("prefers the prefix chord without extended keys in %p", (terminal) => {
    env.terminal = terminal;
    expect(runningQueueRows()).toEqual(["❯ beta two", "  ctrl+x ctrl+s to send now", ""]);
  });

  it("does not advertise modified Return in Windows Terminal without a keyboard reply", () => {
    env.terminal = "windows-terminal";
    expect(runningQueueRows()).toContain("  ctrl+x ctrl+s to send now");
  });

  it("prefers the last user binding when modified Return is distinct", () => {
    env.terminal = "ghostty";
    rebindSendNow({ "ctrl+shift+return": "prompt:sendNow" });
    expect(runningQueueRows()).toContain("  ctrl+shift+enter to send now");
  });

  for (const multiplexer of ["TMUX", "STY", undefined]) {
    it.each([
      "ctrl+return ctrl+s",
      "cmd+k",
      "ctrl+x cmd+k",
    ])(`skips unavailable chord %s under ${multiplexer ?? "a basic terminal"}`, (chord) => {
      if (multiplexer !== undefined) process.env[multiplexer] = "fixture";
      rebindSendNow({ "ctrl+k": "prompt:sendNow", [chord]: "prompt:sendNow" });
      expect(runningQueueRows()).toContain("  ctrl+k to send now");
    });
  }

  it("uses the last binding when every user chord needs extended input", () => {
    rebindSendNow({
      "ctrl+x ctrl+s": null,
      "ctrl+return": null,
      "ctrl+shift+return": "prompt:sendNow",
    });
    expect(runningQueueRows()).toContain("  ctrl+shift+enter to send now");
  });

  it("omits the hint when every send-now binding is removed", () => {
    rebindSendNow({ "ctrl+x ctrl+s": null, "ctrl+return": null });
    expect(runningQueueRows()).toEqual(["❯ beta two", ""]);
  });

  it("leaves the send-now key out while the session is idle, a prompt's hooks run, or only a command waits", () => {
    const hintShown = (): boolean =>
      new StringViewQueue().render(80).some((row) => stripAnsi(row).includes("to send now"));
    queueStore.setState(() => ({ messages: [{ id: "q1", text: "held", expanded: "held" }] }));
    expect(hintShown()).toBe(false);

    generatorActiveRef.current = true;
    queueStore.setState(() => ({
      messages: [{ id: "q1", text: "held", expanded: "held", screening: { state: "pending" } }],
    }));
    expect(hintShown()).toBe(false);

    queueStore.setState(() => ({ messages: [{ id: "q1", text: "/help", expanded: "/help" }] }));
    expect(hintShown()).toBe(false);
  });

  it("subscribes to queue changes and unsubscribes on teardown", () => {
    const queue = new StringViewQueue();
    let renders = 0;
    queue.mount({ requestRender: () => renders++, pushFocus: () => {}, popFocus: () => {} });

    queueStore.setState(() => ({ messages: [{ id: "q1", text: "hi", expanded: "hi" }] }));
    expect(renders).toBe(1);

    queue.unmount();
    queueStore.setState(() => ({ messages: [] }));
    expect(renders).toBe(1);
  });

  it("counts a main-directed agent message until delivery and repaints both transitions", () => {
    const unregister = registerMainInbox("queue-main");
    const queue = new StringViewQueue();
    let renders = 0;
    queue.mount({ requestRender: () => renders++, pushFocus: () => {}, popFocus: () => {} });

    enqueue("main", "a pending result", undefined, "worker");
    expect(renders).toBe(1);
    expect(queue.render(48).map(stripAnsi)).toEqual(["› 1 agent message waiting", ""]);
    expect(queueStore.getState().messages).toEqual([]);

    emitQueue.drainForBoundary("mid_turn");
    expect(renders).toBe(2);
    expect(queue.render(48)).toEqual([]);

    queue.unmount();
    enqueue("main", "later", undefined, "worker");
    expect(renders).toBe(2);
    unregister();
  });

  it("collapses every waiting agent message into one muted count, naming no sender and no text", () => {
    const unregister = registerMainInbox("queue-main");
    enqueueAgentMessages(["first result", "second result\nwith detail", "third result"]);

    const rows = new StringViewQueue().render(48);

    expect(rows).toEqual([
      renderTextWithStyles("› 3 agent messages waiting", { color: Color.muted }),
      "",
    ]);
    unregister();
  });

  it("cuts the count to a narrow terminal", () => {
    const unregister = registerMainInbox("queue-main");
    enqueueAgentMessages(["a pending result", "another"]);

    const [row] = new StringViewQueue().render(12).map(stripAnsi);

    expect(row).toStartWith("› 2 agent");
    expect(stringWidth(row ?? "")).toBeLessThanOrEqual(12);
    unregister();
  });

  it("keeps send-now under the user's prompt, with the agent count after it", () => {
    const unregister = registerMainInbox("queue-main");
    enqueueAgentMessages(["a pending result"]);
    const rows = runningQueueRows();
    expect(rows).toEqual([
      "❯ beta two",
      "  ctrl+x ctrl+s to send now",
      "",
      "› 1 agent message waiting",
      "",
    ]);
    queueStore.setState(() => ({ messages: [] }));
    expect(new StringViewQueue().render(80).map(stripAnsi).join("\n")).not.toContain("to send now");
    unregister();
  });

  it("lists every queued prompt before a single count of many agent messages", () => {
    const unregister = registerMainInbox("queue-main");
    enqueueAgentMessages(["first result", "second result", "third result"]);
    queueStore.setState(() => ({
      messages: [
        { id: "q1", text: "first queued", expanded: "first queued" },
        { id: "q2", text: "!echo bash-ok", expanded: "!echo bash-ok" },
      ],
    }));

    const rows = new StringViewQueue().render(80).map((row) => stripAnsi(row).trimEnd());

    expect(rows).toEqual([
      "❯ first queued",
      "",
      "! echo bash-ok",
      "",
      "› 3 agent messages waiting",
      "",
    ]);
    unregister();
  });

  it("repaints when an agent steer queues, and stops after teardown", () => {
    const queue = new StringViewQueue();
    let renders = 0;
    queue.mount({ requestRender: () => renders++, pushFocus: () => {}, popFocus: () => {} });

    queueAgentSteer(STEER_FORK, { text: "steer", blocks: [] });
    expect(renders).toBe(1);

    queue.unmount();
    resetSteerEmitThrottleForTests();
    queueAgentSteer(STEER_FORK, { text: "again", blocks: [] });
    expect(renders).toBe(1);
  });

  it("previews a queued spoken entry as a user row even when its text starts with ! or /", () => {
    generatorActiveRef.current = true;
    queueStore.setState(() => ({
      messages: [
        {
          id: "q-spoken-preview",
          text: "!echo spoken",
          expanded: "!echo spoken",
          origin: "voice",
          spoken: {
            requestId: "req-preview",
            callerMayNotKnow: true,
            prepareAtRest: () => {},
            abortAtRest: () => {},
            onWithdrawn: () => {},
          },
        },
      ],
    }));
    const rows = new StringViewQueue().render(80).map((line) => stripAnsi(line));
    expect(rows.some((line) => line.includes("!echo spoken"))).toBe(true);
    expect(rows.some((line) => line.includes("to send now"))).toBe(true);
  });
});
