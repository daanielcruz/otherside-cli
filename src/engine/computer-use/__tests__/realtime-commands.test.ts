import { describe, expect, test } from "bun:test";
import { type WindowCommand, WindowRefusal } from "@/platform/computer-use/index.ts";
import { helperKey } from "../key-names.ts";
import { createCommandRunner, refusalStep, typingInputs } from "../realtime-commands.ts";

function fixture(refuse?: (command: WindowCommand) => string | undefined) {
  const sent: WindowCommand[] = [];
  const runner = createCommandRunner(async (command) => {
    sent.push(command);
    const refusal = refuse?.(command);
    if (refusal) throw new WindowRefusal(refusal);
    return { acted: true };
  });
  return { sent, runner };
}

const live = { scope: "screen", stream: true } as const;

describe("command mapping", () => {
  test("a move goes to the stream pixel and the next click lands there", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.move", x: { absolute: 126 }, y: { absolute: 130 } });
    const step = await runner.run({ type: "computer.click", button: "left" });
    expect(step).toEqual({ outcome: { status: "succeeded" }, inputs: 1 });
    expect(sent).toEqual([
      { ...live, action: "move", x: 126, y: 130 },
      { ...live, action: "click", x: 126, y: 130, button: "left" },
    ]);
  });

  test("a click before any move is refused, not guessed", async () => {
    const { sent, runner } = fixture();
    const step = await runner.run({ type: "computer.click" });
    expect(step.outcome).toEqual({ status: "failed", code: "invalid_command" });
    expect(sent).toEqual([]);
  });

  test("a refused move leaves no position for the next click", async () => {
    const { runner } = fixture((command) =>
      command.action === "move"
        ? "Computer use cannot target its own application or terminal."
        : undefined,
    );
    await runner.run({ type: "computer.move", x: { absolute: 1 }, y: { absolute: 2 } });
    const step = await runner.run({ type: "computer.click" });
    expect(step.outcome).toEqual({ status: "failed", code: "invalid_command" });
  });

  test("text types each line with Return between lines", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.text", text: "Café 42" });
    expect(sent).toEqual([{ ...live, action: "type", text: "Café 42" }]);
    expect(typingInputs("a\n\nb")).toEqual([
      { action: "type", text: "a" },
      { action: "key", key: "return" },
      { action: "key", key: "return" },
      { action: "type", text: "b" },
    ]);
  });

  test("text the helper cannot type is refused before reaching it", async () => {
    const { sent, runner } = fixture();
    const step = await runner.run({ type: "computer.text", text: "tab\there" });
    expect(step).toEqual({ outcome: { status: "failed", code: "invalid_command" }, inputs: 0 });
    expect(sent).toEqual([]);
  });

  test("a key press uses the helper's key names", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.press", key: "Enter" });
    expect(sent).toEqual([{ ...live, action: "key", key: "return" }]);
    expect(helperKey("command+shift+backspace")).toBe("cmd+shift+delete");
  });

  test("inspect and ink succeed without touching the screen", async () => {
    const { sent, runner } = fixture();
    expect((await runner.run({ type: "computer.inspect" })).outcome.status).toBe("succeeded");
    const ink = { type: "computer.ink", tool: "pen", points: [[1, 2]], color: "red" };
    expect(await runner.run(ink)).toEqual({ outcome: { status: "succeeded" }, inputs: 0 });
    const answer = { type: "computer.ink", tool: "text1", points: ["9,9"], text: " Lab Form " };
    expect(await runner.run(answer)).toEqual({
      outcome: { status: "succeeded" },
      inputs: 0,
      note: "Lab Form",
    });
    expect(sent).toEqual([]);
  });

  test("a held key is released by name, or with every other held key", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.hold", key: "command" });
    await runner.run({ type: "computer.hold", key: "shift" });
    await runner.run({ type: "computer.release", key: "shift" });
    expect(await runner.run({ type: "computer.release" })).toEqual({
      outcome: { status: "succeeded" },
      inputs: 1,
    });
    expect(await runner.run({ type: "computer.release" })).toEqual({
      outcome: { status: "succeeded" },
      inputs: 0,
    });
    expect(sent).toEqual([
      { ...live, action: "hold", key: "cmd" },
      { ...live, action: "hold", key: "shift" },
      { ...live, action: "release", key: "shift" },
      { ...live, action: "release", key: "cmd" },
    ]);
  });

  test("a pressed character is a shortcut's key while a key is held, typed text otherwise", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.press", character: "l" });
    await runner.run({ type: "computer.hold", key: "cmd" });
    await runner.run({ type: "computer.press", character: "L" });
    expect(sent).toEqual([
      { ...live, action: "type", text: "l" },
      { ...live, action: "hold", key: "cmd" },
      { ...live, action: "key", key: "l" },
    ]);
  });

  test("a scroll happens at the pointer, in parts when it is long", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.move", x: { absolute: 50 }, y: { absolute: 60 } });
    const step = await runner.run({ type: "computer.scroll", dy: -1500, dx: 0 });
    expect(step).toEqual({ outcome: { status: "succeeded" }, inputs: 2 });
    expect(sent.slice(1)).toEqual([
      { ...live, action: "scroll", x: 50, y: 60, deltaX: 0, deltaY: -1200 },
      { ...live, action: "scroll", x: 50, y: 60, deltaX: 0, deltaY: -300 },
    ]);
  });

  test("a drag runs from where the button went down to where it is released", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.move", x: { absolute: 10 }, y: { absolute: 20 } });
    await runner.run({ type: "computer.drag", button: "left" });
    await runner.run({ type: "computer.move", x: { relative: 30 }, y: { relative: -5 } });
    expect((await runner.run({ type: "computer.release" })).inputs).toBe(1);
    expect(sent).toEqual([
      { ...live, action: "move", x: 10, y: 20 },
      { ...live, action: "drag", x: 10, y: 20, endX: 40, endY: 15, button: "left" },
    ]);
  });

  test("a pause succeeds without touching the screen", async () => {
    const { sent, runner } = fixture();
    expect((await runner.run({ type: "computer.sleep", ms: 1 })).outcome.status).toBe("succeeded");
    expect((await runner.run({ type: "computer.wait", timestamp: 0 })).outcome.status).toBe(
      "succeeded",
    );
    expect(sent).toEqual([]);
  });

  test("a named hotkey goes to the helper by name", async () => {
    const { sent, runner } = fixture();
    await runner.run({ type: "computer.hotkey", name: "spotlight" });
    expect(sent).toEqual([{ scope: "screen", action: "hotkey", name: "spotlight" }]);
  });

  test("the end of the service's turn succeeds without ending the session", async () => {
    const { sent, runner } = fixture();
    expect(await runner.run({ type: "computer.stop" })).toEqual({
      outcome: { status: "succeeded" },
      inputs: 0,
    });
    expect(sent).toEqual([]);
  });

  test("hang up succeeds and ends the session", async () => {
    const { runner } = fixture();
    expect(await runner.run({ type: "computer.hangup" })).toEqual({
      outcome: { status: "succeeded" },
      inputs: 0,
      end: {},
    });
  });

  test("unknown or malformed commands are refused", async () => {
    const { sent, runner } = fixture();
    for (const body of [
      { type: "computer.scroll", dy: 3 },
      { type: "computer.scroll", dy: -240, dx: 0 },
      { type: "computer.drag", button: "left" },
      { type: "computer.move", x: { relative: 5 }, y: { absolute: 1 } },
      { type: "computer.click", button: "left", count: 2 },
      undefined,
      "computer.click",
    ])
      expect((await runner.run(body)).outcome).toEqual({
        status: "failed",
        code: "invalid_command",
      });
    expect(sent).toEqual([]);
  });
});

describe("helper refusals", () => {
  test("a takeover is reported as interrupted by user input", () => {
    expect(refusalStep(new WindowRefusal("Paused: the user took over."), 0)).toEqual({
      outcome: { status: "interrupted", code: "user_input" },
      inputs: 0,
    });
  });

  test("the user's stop is reported and ends the session", () => {
    expect(refusalStep(new WindowRefusal("Stopped by the user."), 0)).toEqual({
      outcome: { status: "interrupted", code: "user_input" },
      inputs: 0,
      end: { failure: "cancelled" },
    });
  });

  test("a changed target is a stale context", () => {
    const step = refusalStep(
      new WindowRefusal("The screen target changed. Observe again before input."),
      0,
    );
    expect(step.outcome).toEqual({ status: "skipped", code: "stale_context" });
  });

  test("a protected target is refused and the session goes on", () => {
    const step = refusalStep(new WindowRefusal("Secure keyboard input is active."), 0);
    expect(step).toEqual({ outcome: { status: "failed", code: "invalid_command" }, inputs: 0 });
  });

  test("a lost helper ends the session", () => {
    expect(refusalStep(new Error("Computer Use helper closed."), 1).end).toEqual({
      failure: "helper_unavailable",
    });
  });

  test("after a takeover the next input resumes the stream first", async () => {
    let paused = true;
    const { sent, runner } = fixture((command) => {
      if (command.action !== "move" || !paused) return undefined;
      paused = false;
      return "Paused: the user took over.";
    });
    const move = { type: "computer.move", x: { absolute: 1 }, y: { absolute: 2 } };
    expect((await runner.run(move)).outcome.status).toBe("interrupted");
    expect((await runner.run(move)).outcome.status).toBe("succeeded");
    expect(sent.map(({ action }) => action)).toEqual(["move", "resume", "move"]);
  });
});
