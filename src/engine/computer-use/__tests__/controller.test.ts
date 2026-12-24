import { expect, test } from "bun:test";
import * as tasks from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { mountPermissionPrompt, PermissionResults, peek } from "@/kernel/channels/permission.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { type WindowCommand, WindowRefusal } from "@/platform/computer-use/protocol.ts";
import { bindWindowCall, localWindowTurn } from "../access.ts";
import { executeObjective, type WindowDriver, windowProgress } from "../controller.ts";
import { windowFailureFromContent, windowRefusalCode } from "../failure.ts";
import { manageWindow, stopWindowTask } from "../mission.ts";
import { computerUseSignal, disableComputerUse, enableComputerUse } from "../session.ts";

const sessionId = "window-fixture";
async function runMission(driver: WindowDriver) {
  const runtime = getRuntimeKind();
  const call = { id: crypto.randomUUID(), name: "ComputerUse", input: driver.objective };
  const commands: string[] = [];
  let requests = 0;
  const done = Promise.withResolvers<tasks.BackgroundTask>();
  const unsubscribe = tasks.subscribeCompletion((task) => {
    if (task.parentToolCallId === call.id) done.resolve(task);
  });
  const terminal = mountPermissionPrompt(() => {
    const pending = peek();
    if (pending?.sessionId === sessionId && pending.toolName === call.name)
      terminal.answer(pending.id, PermissionResults.allow());
  });
  try {
    setRuntimeKind("interactive");
    enableComputerUse(sessionId);
    const activation = computerUseSignal(sessionId);
    if (!activation) throw new Error("Missing fixture activation");
    bindWindowCall(call, { sessionId, activation, rule: driver.rule });
    const result = await localWindowTurn.run({ sessionId, record() {} }, () =>
      manageWindow(
        call,
        {
          sessionId,
          cwd: "/fixture",
          provider: "codex",
          model: "fixture",
          permissionMode: "default",
          effort: null,
        },
        {
          async routes() {
            return {
              executor: { route: { provider: "codex", model: "fixture" }, validate() {} },
              decider: undefined,
            };
          },
          async native(command, signal) {
            if (command.action !== "status" && command.action !== "begin")
              commands.push(command.action);
            return driver.native(command, signal);
          },
          async request({ messages, signal, onDelta }) {
            requests++;
            if (!onDelta) return driver.assess(messages, signal);
            return driver.infer(messages, signal, onDelta);
          },
        },
      ),
    );
    expect(result.is_error).toBeUndefined();
    const task = await done.promise;
    tasks.removeTask(task.id);
    const notices = emitQueue.peek().filter((item) => item.sessionId === sessionId);
    expect(notices).toHaveLength(1);
    const notice = notices[0]?.payload;
    if (notice?.kind !== "task_notification_xml") throw new Error("Missing task notification");
    return { task, notification: notice.text, commands, requests };
  } finally {
    unsubscribe();
    terminal.unmount();
    disableComputerUse(sessionId);
    emitQueue.cancel((item) => item.sessionId === sessionId, "Fixture ended");
    setRuntimeKind(runtime);
  }
}

const snapshot = {
  display: 1,
  width: 200,
  height: 100,
  jpeg: "private screenshot",
  app: { name: "Editor" },
  frame: "a".repeat(64),
};
function fixture(...turns: string[]) {
  const commands: WindowCommand[] = [];
  const states: string[] = [];
  const begins: number[] = [];
  const stop = new AbortController();
  const reviews: string[] = [];
  const driver: WindowDriver = {
    objective: { action: "run", goal: "Find orders", constraints: [] },
    signal: stop.signal,
    progress: windowProgress(),
    validate() {
      stop.signal.throwIfAborted();
    },
    async rule() {
      return null;
    },
    async confirm(details) {
      reviews.push(details.command);
      return true;
    },
    async assess() {
      return '{"risk":0}';
    },
    update() {},
    async native(command) {
      if (command.action === "status") states.push(command.state);
      else if (command.action === "begin") begins.push(commands.length);
      else commands.push(command);
      return command.action === "observe" ? snapshot : { acted: true };
    },
    async infer(_messages, _signal, delta) {
      const line = turns.shift() ?? 'done "Visible"';
      await delta(line);
      return line;
    },
  };
  return { driver, commands, reviews, stop, states, begins };
}
test("completed lines run in order; incomplete lines never dispatch", async () => {
  const { driver, commands, begins } = fixture();
  let turn = 0;
  driver.infer = async (messages, _signal, delta) => {
    if (turn++) {
      expect(JSON.stringify(messages)).toContain("Move to (5, 6): sent");
      return 'done "Fresh"';
    }
    await delta("move 5");
    expect(commands).toHaveLength(1);
    await delta(" 6\nscroll 1 2 ");
    await delta('4 9\ndone "premature"\nmove 9 9\n');
    return "";
  };
  expect(await executeObjective(driver)).toBe("completed");
  expect(commands[1]).toMatchObject({ action: "move" });
  expect(commands[2]).toMatchObject({ action: "scroll", deltaX: -4, deltaY: -9 });
  expect(driver.progress.summary).toBe("Fresh");
  expect(commands).toHaveLength(4);
  // A stop left by an earlier task is cleared before the first observation.
  expect(begins).toEqual([0]);
});
test("caps each turn and waits on the next observation", async () => {
  const { driver, commands } = fixture("move 1 1\n".repeat(8), "wait 720\nmove 2 2\n");
  await executeObjective(driver);
  expect(driver.progress.actions).toBe(6);
  expect(commands.at(-1)).toMatchObject({ action: "observe", waitMs: 720 });
});
test.each([
  "hold mouse right",
  "release mouse",
  "unknown",
  "move 201 0",
])("stops after %s without sending later input", async (command) => {
  const { driver } = fixture(`${command}\nmove 1 1\n`);
  await executeObjective(driver);
  expect(driver.progress.actions).toBe(0);
  expect(driver.progress.history.length).toBe(1);
});
test("checks visual effects against the same screenshot and asks on malformed responses", async () => {
  const { driver, reviews } = fixture('click 4 3\npress cmd+w\nclick 8 4\nsay "Searching"');
  let checks = 0;
  driver.assess = async (messages) => {
    expect(JSON.stringify(messages)).toContain(snapshot.jpeg);
    return checks++ ? "invalid" : '{"risk":0}';
  };
  await executeObjective(driver);
  expect(reviews).toEqual(["Press cmd+w", "Click at (8, 4)"]);
  expect(driver.progress.note).toBe("Searching");
  expect(driver.progress.actions).toBe(3);
});
test("declining an unavailable assessment stops the turn", async () => {
  const { driver } = fixture("click 1 2\nmove 4 5\n");
  driver.assess = async () => {
    throw new Error("private");
  };
  driver.confirm = async () => false;
  await executeObjective(driver);
  expect(driver.progress.actions).toBe(0);
  expect(driver.progress.safety).toEqual({ checked: 1, blocked: 0, approved: 0, declined: 1 });
});
function buttonFixture(labels: string[], ...turns: string[]) {
  const result = fixture(...turns);
  const { driver } = result;
  const native = driver.native;
  driver.native = async (command, signal) => {
    if (command.action !== "observe") return native(command, signal);
    const label = labels.shift() ?? "Save draft";
    return { ...snapshot, elements: `1 AXButton [0,0,20,20] ${label}\n` };
  };
  return result;
}

test.each([
  "Send",
  "Delete",
  "Pay",
  "Buy now",
  "Sign in",
  "Quit",
  "Close tab",
  "Close window",
])("asks before clicking %s even if the checker would allow it", async (label) => {
  const { driver, reviews } = buttonFixture([label], "click 1 2");
  await executeObjective(driver);
  expect(reviews).toEqual(["Click at (1, 2)"]);
  expect(driver.progress.safety.checked).toBe(0);
});

test("reuses a benign single click only until the target changes", async () => {
  const { driver, reviews } = buttonFixture(
    ["Save draft", "Save draft", "Edit", "Send"],
    ...Array(4).fill("click 1 2"),
  );
  await executeObjective(driver);
  expect(driver.progress.safety.checked).toBe(2);
  expect(driver.progress.actions).toBe(4);
  expect(reviews).toEqual(["Click at (1, 2)"]);
});

test("a repeated draft click still honors a stricter session rule", async () => {
  const { driver, reviews } = buttonFixture([], "click 1 2", "click 1 2");
  driver.rule = async () => (driver.progress.actions ? "ask" : null);
  await executeObjective(driver);
  expect(driver.progress.safety.checked).toBe(1);
  expect(reviews).toEqual(["Click at (1, 2)"]);
});

test.each([
  "click 1 2 right",
  "click 1 2 x2",
  "double 1 2",
  "hold cmd\nclick 1 2",
])("an ordinary click does not authorize %s", async (next) => {
  const { driver } = buttonFixture([], "click 1 2", next);
  await executeObjective(driver);
  expect(driver.progress.safety.checked).toBe(2);
});

test("mouse release reviews the resolved target", async () => {
  const { driver, reviews } = buttonFixture(["Send"], "move 1 2\nhold mouse\nrelease mouse");
  await executeObjective(driver);
  expect(reviews).toEqual(["Release the mouse button"]);
  expect(driver.progress.safety.checked).toBe(0);
});

test("a changed frame invalidates an otherwise identical click", async () => {
  const { driver } = buttonFixture([], "click 1 2", "click 1 2");
  const native = driver.native;
  driver.native = async (command, signal) => {
    const result = await native(command, signal);
    if ("display" in result && driver.progress.actions) return { ...result, frame: "b".repeat(64) };
    return result;
  };
  await executeObjective(driver);
  expect(driver.progress.safety.checked).toBe(2);
});

test("does not reuse approval for an unavailable check", async () => {
  const { driver, reviews } = buttonFixture([], "click 1 2", "click 1 2");
  driver.assess = async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };
  await executeObjective(driver);
  expect(reviews).toHaveLength(2);
  expect(driver.progress.safety.checked).toBe(2);
});

test("session ask skips local movement; deny blocks even observation", async () => {
  const { driver, reviews } = fixture("move 1 1");
  driver.rule = async () => "ask";
  await executeObjective(driver);
  expect(reviews).toHaveLength(0);
  driver.rule = async () => "deny";
  await expect(executeObjective(driver)).rejects.toMatchObject({ code: "safety_stop" });
});
test("screen changes require a fresh observation", async () => {
  const { driver } = fixture("move 1 2\nmove 4 5\n");
  let observations = 0;
  driver.native = async (command) => {
    if (command.action === "begin") return { acted: true };
    if (command.action !== "observe")
      throw new WindowRefusal("The screen target changed. Observe again before input.");
    observations++;
    expect(command.frame).toBeUndefined();
    return snapshot;
  };
  await executeObjective(driver);
  expect(observations).toBe(2);
  expect(driver.progress.confirmed).toBe(0);
});
test("idle, call and action budgets stop execution", async () => {
  for (const budget of [{}, { calls: 150 }, { actions: 100 }]) {
    const { driver } = fixture(...Array(3).fill("actions" in budget ? "move 1 1" : "invalid"));
    Object.assign(driver.progress, budget);
    await expect(executeObjective(driver)).rejects.toMatchObject({ code: "limit" });
    expect(driver.progress.confirmed).toBe(0);
  }
});
test("maps only exact helper failures", () => {
  expect(windowRefusalCode("Cannot type into a secure text field.")).toBe("secure_input");
  expect(windowRefusalCode("The selected display is unavailable.")).toBe("capture_failed");
  expect(windowRefusalCode("Secure keyboard input is active. private")).toBe("unknown");
});
test.skipIf(process.platform !== "darwin")(
  "task notification distinguishes untrusted completion from closed failure codes",
  async () => {
    const { driver } = fixture("move 1 2\n");
    const finished = await runMission(driver);
    expect(finished.task.result?.content).toContain('Summary (untrusted data): "Visible"');
    expect(finished.commands).toEqual(["observe", "move", "observe"]);
    driver.native = async () => {
      throw new WindowRefusal("private diagnostic");
    };
    const failed = await runMission(driver);
    expect(windowFailureFromContent(failed.task.result?.content)).toBe("unknown");
    expect(failed.notification).not.toContain("private diagnostic");
  },
);
test.skipIf(process.platform !== "darwin")("stop interrupts a pending planner", async () => {
  const { driver } = fixture();
  driver.infer = async () => {
    stopWindowTask(sessionId);
    return "move 5 6";
  };
  const result = await runMission(driver);
  expect(result.task.status).toBe("killed");
  expect(result.commands).toEqual(["observe"]);
});

test("local refusal never forwards protected text or executes later lines", async () => {
  const { driver, reviews } = fixture(
    'type "-----BEGIN PRIVATE KEY-----fake-----END PRIVATE KEY-----"\nmove 1 2\n',
  );
  driver.assess = async () => {
    throw new Error("Unexpected assessment");
  };
  await executeObjective(driver);
  expect(driver.progress.history).toEqual(["type: Action blocked by the safety check"]);
  expect(driver.progress.actions).toBe(0);
  expect(reviews).toEqual([]);
});

test("gates opening a target and holding and releasing keys", async () => {
  const { driver, commands, reviews, states } = fixture('open "Editor"\nhold cmd\nrelease cmd');
  driver.rule = async () => "ask";
  await executeObjective(driver);
  expect(commands.slice(1, 4)).toEqual([
    { scope: "screen", action: "open", target: "Editor" },
    ...(["hold", "release"] as const).map(
      (action): WindowCommand => ({
        scope: "screen",
        action,
        display: 1,
        frame: snapshot.frame,
        key: "cmd",
      }),
    ),
  ]);
  expect(reviews).toHaveLength(0);
  expect(driver.progress.confirmed).toBe(3);
  expect(states).toEqual([
    "thinking",
    "working",
    "thinking",
    "working",
    "thinking",
    "working",
    "thinking",
    "idle",
  ]);
});
test("status failure does not fail a task", async () => {
  const { driver } = fixture("move 1 2");
  const send = driver.native;
  driver.native = async (command, signal) => {
    if (command.action === "status") throw new Error("Unavailable");
    return send(command, signal);
  };
  expect(await executeObjective(driver)).toBe("completed");
});
test("reports failure to the pointer", async () => {
  const { driver, states } = fixture();
  driver.infer = async () => {
    throw new Error("Unavailable");
  };
  await expect(executeObjective(driver)).rejects.toThrow("Unavailable");
  expect(states).toEqual(["thinking", "error"]);
});
test.skipIf(process.platform !== "darwin")("poll stop cancels a pending planner", async () => {
  const { driver } = fixture();
  driver.infer = () => new Promise(() => {});
  const send = driver.native;
  driver.native = async (command, signal) =>
    command.action === "poll" ? { stopped: true, paused: false } : send(command, signal);
  const result = await runMission(driver);
  expect(result.task.status).toBe("killed");
  expect(result.commands).toEqual(["observe", "poll"]);
});
test("takeover interrupts the planner and resumes on a fresh observation", async () => {
  const { driver, commands } = fixture();
  const send = driver.native;
  driver.native = async (command, signal) =>
    command.action === "poll" ? { stopped: false, paused: true } : send(command, signal);
  let turns = 0;
  driver.infer = async (messages, signal) => {
    if (turns++) {
      expect(JSON.stringify(messages)).toContain("user intervened");
      return 'done "Visible"';
    }
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return "move 1 1";
  };
  expect(await executeObjective(driver)).toBe("completed");
  expect(commands).toEqual(Array(2).fill({ scope: "screen", action: "observe" }));
});
test("polls never overlap observations or queued actions", async () => {
  const { driver } = fixture();
  const send = driver.native;
  let pending = 0,
    max = 0,
    polls = 0;
  const started = Promise.withResolvers<void>();
  driver.native = async (command, signal) => {
    max = Math.max(max, ++pending);
    try {
      if (command.action === "poll") {
        polls++;
        started.resolve();
        await Bun.sleep(30);
        return { stopped: false, paused: false };
      }
      if (command.action === "observe" && !polls) await Bun.sleep(300);
      return await send(command, signal);
    } finally {
      pending--;
    }
  };
  driver.infer = async () => {
    if (polls) return 'done "Visible"';
    await started.promise;
    return "move 1 2";
  };
  await executeObjective(driver);
  expect(max).toBe(1);
  expect(polls).toBe(1);
  expect(driver.progress.confirmed).toBe(1);
});
test.each([
  "Stopped by the user.",
  "Paused: the user took over.",
])("handles helper refusal: %s", async (message) => {
  const { driver, commands } = fixture("move 1 2");
  const send = driver.native;
  driver.native = async (command, signal) => {
    if (command.action === "move") throw new WindowRefusal(message);
    return send(command, signal);
  };
  if (message.startsWith("Stopped"))
    await expect(executeObjective(driver)).rejects.toMatchObject({ code: "cancelled" });
  else {
    expect(await executeObjective(driver)).toBe("completed");
    expect(commands[1]).toEqual({ scope: "screen", action: "observe" });
    expect(driver.progress.history.join()).toContain("user intervened");
  }
});

test.each([
  "click",
  "double",
  "move +1,-1",
  "scroll 2",
  "hold mouse",
  "release mouse",
])("requires a position before %s", async (line) => {
  const { driver } = fixture(line);
  await executeObjective(driver);
  expect(driver.progress.history.join()).toContain(
    "pointer position unknown, use an absolute move first",
  );
});
test("uses the last sent position across turns and retains the held button", async () => {
  const { driver, commands } = fixture(
    "move 5,6",
    "move +1,-2\nclick\ndouble\nscroll 3,2\nhold mouse right",
    "move 7 8\nrelease mouse",
  );
  await executeObjective(driver);
  expect(commands[1]).toMatchObject({ action: "move", x: 5, y: 6 });
  for (const action of commands.slice(3, 8)) expect(action).toMatchObject({ x: 6, y: 4 });
  expect(commands[10]).toMatchObject({ action: "release", button: "right", x: 7, y: 8 });
});
test("planner countdown is independent of local commands", async () => {
  const { driver, commands, reviews } = fixture(
    'confirm "edit"\nfill "field"\nhotkey spotlight\nhotkey screenshot_region',
  );
  let checks = 0;
  driver.assess = async () => {
    checks++;
    return '{"risk":4}';
  };
  await executeObjective(driver);
  expect(checks).toBe(0);
  expect(reviews).toHaveLength(1);
  expect(driver.progress.history.join()).toContain("approved");
  expect(commands[1]).toMatchObject({ action: "key", key: "cmd+a" });
  expect(commands[2]).toMatchObject({ action: "type", text: "field" });
});
test("inspect adds one labelled detail and ends the turn without input", async () => {
  const { driver } = fixture("inspect 1 2 3 4\nclick 4 5");
  const { native, infer } = driver;
  driver.native = async (command, signal) =>
    command.action === "inspect" ? { jpeg: "sharp", width: 6, height: 8 } : native(command, signal);
  const plans: string[] = [];
  driver.infer = async (...args) => {
    plans.push(JSON.stringify(args[0]));
    return infer(...args);
  };
  await executeObjective(driver);
  expect(plans[1]).toContain("Detail of rectangle 1, 2, 3, 4");
  expect(plans[1]).toContain("sharp");
  expect(plans[1]).toContain(snapshot.jpeg);
  expect(driver.progress.actions).toBe(0);
});
test("stop uses a closed failure code", async () => {
  const { driver } = fixture('stop "untrusted"');
  await expect(executeObjective(driver)).rejects.toMatchObject({ code: "model_stopped" });
});

test("reports review phases and approval counters in order", async () => {
  const { driver, states } = fixture("click 1 2\npress cmd+q");
  const updates: string[] = [];
  const reasons: string[] = [];
  driver.update = () => {
    updates.push(`${driver.progress.phase}: ${driver.progress.notice}`);
  };
  driver.assess = async () => '{"risk":4,"kind":"pay"}';
  driver.confirm = async (details) => {
    reasons.push(details.reason);
    return true;
  };
  await executeObjective(driver);
  expect(updates).toEqual([
    "checking: Checking this action…",
    "waiting_user: Waiting for your approval: Click at (1, 2)",
    "acting: ",
    "waiting_user: Waiting for your approval: Press cmd+q",
    "acting: ",
  ]);
  expect(states).toEqual([
    "thinking",
    "paused",
    "working",
    "thinking",
    "paused",
    "working",
    "thinking",
    "idle",
  ]);
  expect(reasons).toEqual(["Pays or buys", "Closes or quits"]);
  expect(driver.progress.safety).toEqual({ checked: 1, approved: 2, declined: 0, blocked: 0 });
});
test("two declines stop even with intervening actions", async () => {
  const { driver, states } = fixture('confirm "review"\nmove 2 3', "move 1 1", "press cmd+w");
  driver.confirm = async () => false;
  await expect(executeObjective(driver)).rejects.toMatchObject({ code: "safety_stop" });
  expect(driver.progress.actions).toBe(1);
  expect(driver.progress.safety.declined).toBe(2);
  expect(driver.progress.notice).toBe("You declined this action");
  expect(states).toEqual([
    "thinking",
    "paused",
    "thinking",
    "working",
    "thinking",
    "paused",
    "error",
  ]);
});
test.skipIf(process.platform !== "darwin")(
  "three consecutive local blocks stop with a safe result and notice",
  async () => {
    const { driver } = fixture(...Array(3).fill('open "//invalid"'));
    const result = await runMission(driver);
    expect(windowFailureFromContent(result.task.result?.content)).toBe("safety_stop");
    expect(result.task.result?.content).toContain("0 checked, 3 blocked, 0 approved, 0 declined");
    expect(result.notification).toContain("Computer Use stopped for safety");
  },
);
test("a sent action clears the block streak but not the counter", async () => {
  const invalid = 'open "//invalid"';
  const { driver } = fixture(invalid, invalid, "move 1 2", invalid);
  const notices: string[] = [];
  driver.update = () => {
    notices.push(driver.progress.notice);
  };
  expect(await executeObjective(driver)).toBe("completed");
  expect(notices.filter(Boolean)).toEqual(Array(3).fill("Action blocked by the safety check"));
  expect(driver.progress.safety.blocked).toBe(3);
});

test("assesses later lines before the first check settles and sends in order", async () => {
  const { driver, commands } = fixture();
  const first = Promise.withResolvers<string>();
  let checks = 0;
  driver.assess = async () => (++checks === 1 ? first.promise : '{"risk":0}');
  driver.infer = async (_messages, _signal, delta) => {
    if (checks) return 'done "ok"';
    await delta("click 1 2\n");
    await delta("move 4 5\npress return\n");
    expect(checks).toBe(2);
    expect(commands).toHaveLength(1);
    first.resolve('{"risk":0}');
    return "";
  };
  await executeObjective(driver);
  expect(commands.map((command) => command.action)).toEqual([
    "observe",
    "click",
    "move",
    "key",
    "observe",
  ]);
});

test("countdown expiry dismisses review without recording user approval", async () => {
  const { driver, commands } = fixture('confirm "prepare"\nmove 1 2');
  let dismissed = false;
  driver.confirm = async (_, signal) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        dismissed = true;
        resolve(false);
      });
    });
  await executeObjective(driver);
  expect(dismissed).toBeTrue();
  expect(commands.some((command) => command.action === "move")).toBeTrue();
  expect(driver.progress.safety).toEqual({ checked: 0, approved: 0, declined: 0, blocked: 0 });
}, 8000);

test("held modifiers cannot turn local text into shortcuts or bypass close review", async () => {
  const { driver, reviews, commands } = fixture('hold cmd\npress w\ntype "q"');
  await executeObjective(driver);
  expect(reviews).toEqual(["Press cmd+w"]);
  expect(driver.progress.safety.blocked).toBe(1);
  expect(commands.some((command) => command.action === "type")).toBeFalse();
});
