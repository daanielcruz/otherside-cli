import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  bindScreen,
  computerUseSignal,
  disableComputerUse,
} from "@/engine/computer-use/session.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { mountPermissionPrompt } from "@/kernel/channels/permission.ts";
import { env } from "@/kernel/std/proc/env.ts";
import { makeDeps } from "@/ui/app/dispatch/__tests__/dispatch-deps-fixture.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import { shouldQueueSubmission } from "@/ui/app/dispatch/string-view-dispatch.ts";
import * as panel from "@/ui/panels/computer-use/string-view.ts";
import { dispatch, listCompletions } from "../dispatch.ts";
import type { SlashResult } from "../types.ts";

const sessionId = "fixture-computer-use";
const appArgument = "org.example.Test-App";
const command = "/computer-use";
const sessionRules = new Set<string>();

function terminal(text: string, source: "direct" | "paired-device" | "queue" = "direct") {
  const guard = new TurnGuard();
  const deps = makeDeps(guard, async () => {});
  deps.session.id = sessionId;
  Object.assign(deps.agent, { sessionAllowedToolPatterns: sessionRules });
  const { promise, resolve } = Promise.withResolvers<SlashResult>();
  deps.applySlashResult = async (result) => resolve(result);
  const handleSlash = createHandleSlash(deps, () => {});
  const reservation = source === "queue" ? guard.reserve() : undefined;
  const origin = source === "paired-device" ? source : undefined;
  expect(handleSlash(text, reservation ?? undefined, origin)).toBe(true);
  return promise;
}

afterEach(() => {
  disableComputerUse(sessionId);
  sessionRules.clear();
});

describe("/computer-use access", () => {
  it("offers a terminal command and never queues stop or off behind an active tool", () => {
    expect(listCompletions("computer-use")[0]?.name).toBe("computer-use");
    expect(shouldQueueSubmission("/computer-use off", true)).toBe(false);
    expect(shouldQueueSubmission("/computer-use stop", true)).toBe(false);
  });

  it("does not accept a slash invocation without the terminal input marker", async () => {
    const deps = makeDeps(new TurnGuard(), async () => {});
    deps.session.id = sessionId;
    const result = await dispatch(command, { ...deps, openOverlay: () => {} });
    expect(result.kind).toBe("refused");
    expect(computerUseSignal(sessionId)).toBeUndefined();
  });

  it.each(["paired-device", "queue"] as const)("refuses %s input", async (source) => {
    const result = await terminal(command, source);
    expect(result.kind).toBe("refused");
    expect(result.metaMessages).toBeUndefined();
    expect(computerUseSignal(sessionId)).toBeUndefined();
  });

  it("refuses SSH input", async () => {
    const ssh = spyOn(env, "isSSH").mockReturnValue(true);
    try {
      expect((await terminal(command)).kind).toBe("refused");
      expect(computerUseSignal(sessionId)).toBeUndefined();
    } finally {
      ssh.mockRestore();
    }
  });

  it("refuses activation outside macOS", async () => {
    const platform = env.platform;
    try {
      env.platform = "linux";
      expect((await terminal(command)).kind).toBe("refused");
      expect(computerUseSignal(sessionId)).toBeUndefined();
    } finally {
      env.platform = platform;
    }
  });
});

describe.skipIf(process.platform !== "darwin" || env.isSSH())("local macOS /computer-use", () => {
  function controls() {
    const host = mountPermissionPrompt(() => {});
    const choose = spyOn(panel, "chooseComputerAccess").mockResolvedValue(undefined);
    return { host, choose };
  }
  let ui: ReturnType<typeof controls>;
  beforeEach(() => {
    ui = controls();
  });
  afterEach(() => {
    ui.choose.mockRestore();
    ui.host.unmount();
  });

  it("only switches on through the local panel, without selecting an app", async () => {
    for (const arg of [appArgument, "on", "*"])
      expect((await terminal(`${command} ${arg}`)).kind).toBe("refused");
    expect(ui.choose).not.toHaveBeenCalled();
    expect((await terminal(command)).metaMessages).toBeUndefined();
    expect(computerUseSignal(sessionId)).toBeUndefined();
    ui.choose.mockResolvedValueOnce(true);
    const result = await terminal(command);
    expect(result.kind).toBe("instant");
    expect(result.shouldQuery).toBeFalsy();
    expect(result.metaMessages?.[0]).toContain("select:ComputerUse");
    expect(computerUseSignal("other-session")).toBeUndefined();
    const activation = computerUseSignal(sessionId);
    expect(activation).toBeDefined();
    await terminal(command);
    expect(computerUseSignal(sessionId)).toBe(activation);
    ui.choose.mockResolvedValueOnce(false);
    await terminal(command);
    expect(ui.choose.mock.calls.at(-1)?.[0].enabled).toBe(true);
    expect(activation?.aborted).toBeTrue();
  });

  it("off invalidates a pending check even if a late result reports success", async () => {
    const shown = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<boolean>();
    ui.choose.mockImplementationOnce(({ signal }) => {
      shown.resolve(signal);
      return answer.promise;
    });
    const opening = terminal(command);
    const signal = await shown.promise;
    await terminal("/computer-use off");
    expect(signal.aborted).toBeTrue();
    answer.resolve(true);
    expect((await opening).metaMessages).toBeUndefined();
    expect(computerUseSignal(sessionId)).toBeUndefined();
  });

  it("off clears only window approvals and aborts an in-flight operation", async () => {
    ui.choose.mockResolvedValueOnce(true);
    await terminal(command);
    sessionRules.add("ComputerUse").add("Bash(ls *)");
    const activation = computerUseSignal(sessionId);
    if (!activation) throw new Error("missing activation");
    const { signal } = bindScreen(activation, new AbortController().signal);
    const result = await terminal("/computer-use off");
    expect([...sessionRules]).toEqual(["Bash(ls *)"]);
    expect(result.metaMessages?.[0]).toContain("disabled");
    expect(signal.aborted).toBe(true);
  });
});
