import { describe, expect, test } from "bun:test";
import { syncStopHookVerdict } from "@/engine/queue/runtime/stop-hook-sync.ts";

describe("syncStopHookVerdict", () => {
  test("a Stop hook with continue:false prevents continuation while decision:block blocks the turn", () => {
    const entry = { matcher: "*", command: "stop-check" };

    expect(
      syncStopHookVerdict(entry, { kind: "prompt_blocked", reason: "Stopped by hook" }),
    ).toEqual({ kind: "stop", reason: "Stopped by hook" });
    expect(
      syncStopHookVerdict(entry, {
        kind: "ok",
        stdout: JSON.stringify({ continue: false }),
        stderr: "",
        exit: 0,
      }),
    ).toEqual({ kind: "stop", reason: "Stopped by hook" });
    expect(
      syncStopHookVerdict(entry, {
        kind: "ok",
        stdout: JSON.stringify({ continue: false, stopReason: "policy stopped turn" }),
        stderr: "",
        exit: 0,
      }),
    ).toEqual({ kind: "stop", reason: "policy stopped turn" });
    expect(
      syncStopHookVerdict(entry, {
        kind: "ok",
        stdout: JSON.stringify({ decision: "block", reason: "not finished yet" }),
        stderr: "",
        exit: 0,
      }),
    ).toEqual({ kind: "block", feedback: "not finished yet" });
  });
});
