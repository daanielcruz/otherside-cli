import { describe, expect, jest, test } from "bun:test";
import { RealtimeScreenRefusal } from "@/engine/providers/codex/realtime-screen/signalling.ts";
import {
  type WindowCommand,
  WindowRefusal,
  type WindowResult,
} from "@/platform/computer-use/index.ts";
import { WindowFailure, windowProgress } from "../controller.ts";
import { executeRealtimeObjective, type RealtimeDriver, requestText } from "../realtime-engine.ts";
import type { RealtimePeer } from "../realtime-peer.ts";
import type { AccessUnit } from "../realtime-video.ts";

class FakePeer implements RealtimePeer {
  readonly sent: string[] = [];
  readonly units: AccessUnit[] = [];
  closed = false;
  private textListener: ((text: string) => void) | undefined;
  private endedListener: (() => void) | undefined;

  async createOffer() {
    return "v=0\r\noffer";
  }
  async applyAnswer() {}
  async opened() {}
  sendText(text: string) {
    this.sent.push(text);
  }
  onText(listener: (text: string) => void) {
    this.textListener = listener;
  }
  onEnded(listener: () => void) {
    this.endedListener = listener;
  }
  sendAccessUnit(unit: AccessUnit) {
    this.units.push(unit);
  }
  async close() {
    this.closed = true;
  }
  receive(event: unknown) {
    this.textListener?.(JSON.stringify(event));
  }
  end() {
    this.endedListener?.();
  }
  events() {
    return this.sent.map((text) => JSON.parse(text));
  }
}

function commands(...updates: unknown[]) {
  return { type: "computer.commands", batch_seq: 1, updates };
}
function ready(id: string, command: unknown) {
  return { op: "ready", command_id: id, input_video_capture_ntp_ms: 0, command };
}

function stateUpdate(id: string, base: number, tasks: { id: number; state: string }[]) {
  return {
    type: "memory.update",
    update: { update_id: id, base_revision: base, upsert_tasks: tasks },
  };
}

function fixture(options: { refuse?: string; session?: () => Promise<string> } = {}) {
  const peer = new FakePeer();
  const native: WindowCommand[] = [];
  const begins: number[] = [];
  const progress = windowProgress();
  const controller = new AbortController();
  let frames: ((chunk: Uint8Array) => void) | undefined;
  const sessions: { offer: string; size: { width: number; height: number } }[] = [];
  const driver: RealtimeDriver = {
    sessionId: "simulation",
    objective: { action: "run", goal: "Click Start.", constraints: ["Never click Send."] },
    signal: controller.signal,
    progress,
    async native(command): Promise<WindowResult> {
      if (command.action === "begin") {
        begins.push(native.length);
        return { acted: true };
      }
      native.push(command);
      if (command.action === "stream") return { stream: { width: 720, height: 508 } };
      if (command.action === "poll") return { stopped: false, paused: false };
      if (options.refuse && command.action !== "stream_stop")
        throw new WindowRefusal(options.refuse);
      return { acted: true };
    },
    watchFrames(_signal, listener) {
      frames = listener;
      return () => {
        frames = undefined;
      };
    },
    async createSession(request) {
      sessions.push({ offer: request.offer, size: request.size });
      return options.session ? options.session() : "v=0\r\nanswer";
    },
    createPeer: () => peer,
    validate() {},
    update() {},
  };
  return { driver, peer, native, begins, progress, controller, sessions, frames: () => frames };
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await Bun.sleep(5);
  if (!condition()) throw new Error("condition not reached");
}

describe("request", () => {
  test("the typed request carries the goal and its constraints", () => {
    expect(
      requestText({ action: "run", goal: "Save the draft.", constraints: ["Never send.", "Stay"] }),
    ).toBe("Save the draft.\nConstraints:\n- Never send.\n- Stay");
  });
});

describe("realtime session", () => {
  test("the stream size goes into the session and the typed request follows", async () => {
    const { driver, peer, sessions, begins } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    // A stop left by an earlier task is cleared before the stream starts.
    expect(begins).toEqual([0]);
    expect(sessions).toEqual([{ offer: "v=0\r\noffer", size: { width: 720, height: 508 } }]);
    expect(peer.events()[0]).toMatchObject({
      type: "input.text.append",
      source: "typed",
      text: "Click Start.\nConstraints:\n- Never click Send.",
    });
    peer.receive(commands(ready("cmd_end", { type: "computer.hangup" })));
    expect(await run).toBe("completed");
  });

  test("an accepted request with no command ends the session without a second request", async () => {
    const { driver, peer, progress } = fixture();
    jest.useFakeTimers();
    try {
      const run = executeRealtimeObjective(driver);
      const settled = run.catch((error: unknown) => error);
      // Timers are fake here, so wait on the event loop's microtasks instead of a sleep.
      for (let tick = 0; tick < 1000 && peer.sent.length === 0; tick++) await Promise.resolve();
      jest.advanceTimersByTime(30_000);
      expect(await settled).toMatchObject({ code: "model_stopped" });
      expect(peer.sent).toHaveLength(1);
      expect(progress.summary).toBe("No command arrived for the request.");
    } finally {
      jest.useRealTimers();
    }
  });

  test("every state update is confirmed with the revision it produces", async () => {
    const { driver, peer } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    peer.receive(stateUpdate("update-1", 0, [{ id: 1, state: "active" }]));
    peer.receive(stateUpdate("update-2", 1, []));
    expect(peer.events().slice(1)).toMatchObject([
      { type: "memory.updated", update_id: "update-1", outcome: "committed", revision: 1 },
      { type: "memory.updated", update_id: "update-2", outcome: "committed", revision: 2 },
    ]);
    peer.receive(commands(ready("cmd_end", { type: "computer.hangup" })));
    await run;
  });

  test("the task closing ends the session with the on-screen answer, after its commands ran", async () => {
    const { driver, peer, progress } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    peer.receive(stateUpdate("update-1", 0, [{ id: 1, state: "active" }]));
    peer.receive(commands(ready("cmd_ink", { type: "computer.ink", text: "Lab Form" })));
    peer.receive(stateUpdate("update-2", 1, [{ id: 1, state: "done" }]));
    expect(await run).toBe("completed");
    expect(progress.summary).toBe("Lab Form");
    expect(peer.events().some((event) => event.type === "computer.command.results")).toBe(true);
  });

  test("a task the service keeps open outlasts the quiet limit of a session without task state", async () => {
    const { driver, peer, progress } = fixture();
    jest.useFakeTimers();
    try {
      const run = executeRealtimeObjective(driver);
      const settled = run.catch((error: unknown) => error);
      for (let tick = 0; tick < 1000 && peer.sent.length === 0; tick++) await Promise.resolve();
      peer.receive(stateUpdate("update-1", 0, [{ id: 1, state: "active" }]));
      peer.receive(commands(ready("cmd_look", { type: "computer.inspect" })));
      // The quiet limit starts a few microtasks after the command's result is sent.
      for (let tick = 0; tick < 1000; tick++) await Promise.resolve();
      expect(peer.sent).toHaveLength(3);
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      expect(progress.summary).toBe("");
      jest.advanceTimersByTime(60_000);
      expect(await settled).toMatchObject({ code: "model_stopped" });
      expect(progress.summary).toBe("The service stopped sending commands for the task.");
    } finally {
      jest.useRealTimers();
    }
  });

  test("helper frames reach the peer as access units", async () => {
    const { driver, peer, frames } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    const record = new Uint8Array(12 + 4);
    new DataView(record.buffer).setUint32(0, 4);
    record.set([0, 0, 1, 0x65], 12);
    frames()?.(record);
    expect(peer.units).toHaveLength(1);
    peer.receive(commands(ready("cmd_end", { type: "computer.hangup" })));
    await run;
  });

  test("commands run in order and each gets its own result", async () => {
    const { driver, peer, native } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    peer.receive(
      commands(
        ready("cmd_move", { type: "computer.move", x: { absolute: 10 }, y: { absolute: 20 } }),
        ready("cmd_click", { type: "computer.click", button: "left" }),
        ready("cmd_odd", { type: "computer.unknown" }),
      ),
    );
    await until(() => peer.sent.length === 4);
    const results = peer.events().slice(1);
    expect(results.map((event) => event.results[0].command_id)).toEqual([
      "cmd_move",
      "cmd_click",
      "cmd_odd",
    ]);
    expect(results.map((event) => event.results[0].status)).toEqual([
      "succeeded",
      "succeeded",
      "failed",
    ]);
    expect(results[2].results[0].code).toBe("invalid_command");
    expect(native.filter(({ action }) => action !== "poll").map(({ action }) => action)).toEqual([
      "stream",
      "move",
      "click",
    ]);
    peer.receive(commands(ready("cmd_end", { type: "computer.hangup" })));
    await run;
  });

  test("a user stop ends the session as cancelled after reporting the command", async () => {
    const { driver, peer } = fixture({ refuse: "Stopped by the user." });
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    peer.receive(
      commands(
        ready("cmd_move", { type: "computer.move", x: { absolute: 1 }, y: { absolute: 1 } }),
      ),
    );
    await expect(run).rejects.toMatchObject({ code: "cancelled" });
    expect(peer.events()[1].results[0]).toEqual({
      command_id: "cmd_move",
      status: "interrupted",
      code: "user_input",
    });
  });

  test("a service error ends the session with its reason as the summary", async () => {
    const { driver, peer, progress } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    peer.receive({ type: "error", error: { code: "invalid_session", message: "Bad state." } });
    await expect(run).rejects.toBeInstanceOf(WindowFailure);
    expect(progress.summary).toBe("invalid_session: Bad state.");
  });

  test("a refused session create is reported as refused and the stream stops", async () => {
    const { driver, native, peer } = fixture({
      session: async () => {
        throw new RealtimeScreenRefusal("refused (HTTP 401)");
      },
    });
    await expect(executeRealtimeObjective(driver)).rejects.toMatchObject({
      code: "realtime_refused",
    });
    expect(native.map(({ action }) => action)).toEqual(["stream", "stream_stop"]);
    expect(peer.closed).toBe(true);
  });

  test("a lost connection ends the session", async () => {
    const { driver, peer } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    peer.end();
    await expect(run).rejects.toMatchObject({ code: "realtime_lost" });
  });

  test("stopping the operation ends the session as cancelled", async () => {
    const { driver, peer, controller } = fixture();
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    controller.abort();
    await expect(run).rejects.toMatchObject({ code: "cancelled" });
    expect(peer.closed).toBe(true);
  });

  test("a steer sends another typed request", async () => {
    const { driver, peer } = fixture();
    let steer: ((text: string) => void) | undefined;
    driver.onSteer = (send) => {
      steer = send;
    };
    const run = executeRealtimeObjective(driver);
    await until(() => peer.sent.length > 0);
    steer?.("Use the second field.");
    expect(peer.events()[1]).toMatchObject({
      type: "input.text.append",
      text: "Use the second field.",
    });
    peer.receive(commands(ready("cmd_end", { type: "computer.hangup" })));
    await run;
  });
});
