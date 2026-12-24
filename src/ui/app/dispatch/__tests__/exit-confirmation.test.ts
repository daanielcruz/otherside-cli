import { afterEach, describe, expect, it } from "bun:test";
import type { SlashResult } from "@/commands/types.ts";
import {
  clear as clearBackgroundTasks,
  startShellTask,
} from "@/engine/background/tasks/background.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";

const key = (name: string): KeyEventData => ({
  kind: "key",
  fn: false,
  name,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: undefined,
  raw: undefined,
  isPasted: false,
});

const mountedHosts: StringViewOverlayHost[] = [];

afterEach(() => {
  for (const host of mountedHosts) host.unmount();
  mountedHosts.length = 0;
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
  clearBackgroundTasks();
});

const WAIT_LIMIT_MS = 2_000;

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** The first /exit loads the worktree module, so leaving can take more than a tick. */
async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!condition() && Date.now() < deadline) await settle();
}

function runningShell(): void {
  startShellTask({ shellId: "b1", command: "sleep 300", parentToolCallId: "call-b1" });
}

function openExitPanel(): string | undefined {
  return overlayStore.getState().openStack.at(-1)?.name;
}

function setup() {
  let exits = 0;
  const results: SlashResult[] = [];
  const deps = {
    session: { id: "s1", cwd: "/tmp", eventSeq: 0, messages: [], worktree: null },
    broker: { read: () => ({ provider: "anthropic", model: "claude-sonnet-5" }) },
    agent: { deps: { config: {} } },
    version: "test",
    exit: () => {
      exits += 1;
    },
    mainLastContext: {},
    turnGuard: new TurnGuard(),
    turnLifecycle: { beginTurn: () => {}, endTurn: () => {} },
    clearTranscript: () => {},
    applySlashResult: async (result: SlashResult) => {
      results.push(result);
    },
    slashLifecycle: { onSessionFinalize: () => {} },
    pushQueued: () => {},
  } as unknown as DispatchLoopDeps;
  const host = new StringViewOverlayHost();
  host.mount({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
  mountedHosts.push(host);
  return {
    handleSlash: createHandleSlash(deps, () => {}),
    host,
    results,
    exitCount: () => exits,
  };
}

describe("/exit with background work running", () => {
  it("leaves at once when nothing runs in the background", async () => {
    const { handleSlash, exitCount } = setup();

    handleSlash("/exit");
    await waitUntil(() => exitCount() > 0);

    expect(openExitPanel()).toBeUndefined();
    expect(exitCount()).toBe(1);
  });

  it("asks first, and Esc keeps the session", async () => {
    runningShell();
    const { handleSlash, host, exitCount } = setup();

    handleSlash("/exit");
    await settle();
    expect(openExitPanel()).toBe("exit");
    expect(stripAnsi(host.render(80).join("\n"))).toContain("shell · sleep 300");

    host.handleKey(key("escape"));
    await settle();

    expect(openExitPanel()).toBeUndefined();
    expect(exitCount()).toBe(0);
  });

  it("asks on /quit too, and Stay keeps the session", async () => {
    runningShell();
    const { handleSlash, host, exitCount } = setup();

    handleSlash("/quit");
    await settle();
    host.handleKey(key("down"));
    host.handleKey(key("return"));
    await settle();

    expect(openExitPanel()).toBeUndefined();
    expect(exitCount()).toBe(0);
  });

  it("leaves on Exit and stop tasks", async () => {
    runningShell();
    const { handleSlash, host, exitCount } = setup();

    handleSlash("/exit");
    await settle();
    host.handleKey(key("return"));
    await waitUntil(() => exitCount() > 0);

    expect(openExitPanel()).toBeUndefined();
    expect(exitCount()).toBe(1);
  });

  it("is refused from a paired device instead of asking on this screen", async () => {
    runningShell();
    const { handleSlash, results, exitCount } = setup();

    handleSlash("/exit", undefined, "paired-device");
    await settle();

    expect(openExitPanel()).toBeUndefined();
    expect(exitCount()).toBe(0);
    expect(results.map((result) => result.kind)).toEqual(["refused"]);
  });
});
