import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { isPromptHeldByOverlay, overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { SYNTHETIC_ESCAPE } from "@/ui/chrome/panel-keys.ts";
import { endTypingHold, noteDraftKeystroke } from "@/ui/input/typing-hold.ts";
import { showComputerAccess } from "@/ui/panels/computer-use/string-view.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { Glyph } from "@/ui/theme/theme.ts";

type Service = Parameters<typeof showComputerAccess>[1];
type Access = Awaited<ReturnType<Service["check"]>>;
const ready = { accessibility: true, screenRecording: true };
const blocked = { accessibility: false, screenRecording: false };
const host = new StringViewOverlayHost();
const focus = new StringFocusStack();
let rows: number;

beforeEach(() => {
  rows = 24;
  host.mount({
    requestRender() {},
    terminalRows: () => rows,
    currentFocus: () => focus.current(),
    pushFocus: (target) => focus.push(target),
    popFocus: (target) => focus.pop(target),
  });
});

afterEach(async () => {
  host.unmount();
  endTypingHold();
  await Promise.resolve();
  while (overlayStore.getState().openStack.length) overlayStack.closeTop();
});

function fixture(overrides: Partial<Service> = {}) {
  const abort = new AbortController();
  const opened: string[] = [];
  const checks: AbortSignal[] = [];
  const state = { access: ready };
  const options: ReturnType<Service["read"]> = {
    engine: "default",
    default: {
      engine: "default",
      usable: true,
      executor: { provider: "anthropic", model: "claude-haiku-5-5" },
    },
    realtime: {
      engine: "realtime",
      usable: true,
      executor: { provider: "codex", model: "sd-fast" },
    },
  };
  const service: Service = {
    read: () => ({ ...options }),
    save: (patch) => {
      Object.assign(options, patch);
    },
    async check(signal) {
      checks.push(signal);
      return state.access;
    },
    async open(permission) {
      opened.push(permission);
    },
    ...overrides,
  };
  return {
    options,
    state,
    checks,
    opened,
    abort,
    choose(enabled = false) {
      return showComputerAccess({ sessionId: "session", enabled, signal: abort.signal }, service);
    },
  };
}

function frame(width = 80): string {
  const lines = host.render(width).map(stripAnsi);
  expect(lines.length).toBeLessThanOrEqual(rows);
  for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(width);
  return lines.join("\n");
}

function press(name: string, modifiers: Partial<KeyEventData> = {}): void {
  expect(focus.route({ ...SYNTHETIC_ESCAPE, name, sequence: name, raw: name, ...modifiers })).toBe(
    true,
  );
}

describe("Computer Use session control", () => {
  it("requires a drawn action and plain Enter before rechecking both grants", async () => {
    const ui = fixture();
    const choice = ui.choose();
    expect(isPromptHeldByOverlay()).toBe(true);
    expect(frame()).toContain("Checking");
    await Promise.resolve();
    press("return");
    const view = frame();
    expect(view).toContain("Computer Use: Off\n\n");
    expect(view).toMatch(/Accessibility +Allowed/);
    expect(view).toMatch(/Screen Recording +Allowed/);
    expect(view.split(Glyph.chevron)).toHaveLength(2);
    expect(view).toContain(`${Glyph.chevron}Turn on`);
    expect(view).toContain("Enter to select · r to refresh · Esc to cancel");
    press("return", { isPasted: true });
    press("r", { isPasted: true });
    press("return", { shift: true });
    press("1");
    press("space");
    expect(ui.checks).toHaveLength(1);
    press("return");
    expect(await choice).toBe(true);
    expect(ui.checks).toHaveLength(2);
    expect(ui.opened).toEqual([]);
    expect(focus.current()).toBeUndefined();
    expect(isPromptHeldByOverlay()).toBe(false);
  });

  it("guides one missing permission at a time, without opening or enabling automatically", async () => {
    const ui = fixture();
    ui.state.access = blocked;
    const choice = ui.choose();
    await Promise.resolve();
    expect(frame()).toContain(`${Glyph.chevron}Turn on`);
    press("return");
    await Promise.resolve();
    press("return");
    expect(ui.opened).toEqual([]);
    expect(frame()).toContain(`${Glyph.chevron}Open Accessibility settings`);
    expect(frame()).toContain("Restart");
    press("return");
    await Promise.resolve();
    expect(ui.opened).toEqual(["accessibility"]);
    ui.state.access = { ...ready, screenRecording: false };
    press("r");
    await Promise.resolve();
    press("return");
    expect(ui.opened).toEqual(["accessibility"]);
    expect(frame()).toContain(`${Glyph.chevron}Open Screen Recording settings`);
    press("return");
    await Promise.resolve();
    expect(ui.opened).toEqual(["accessibility", "screenRecording"]);
    ui.state.access = ready;
    press("r");
    await Promise.resolve();
    expect(frame()).toContain("Computer Use: Off");
    expect(frame()).toContain(`${Glyph.chevron}Turn on`);
    press("return");
    expect(await choice).toBe(true);
  });

  it("never uses a prior success if a grant disappeared during confirmation", async () => {
    const ui = fixture();
    const choice = ui.choose();
    await Promise.resolve();
    frame();
    ui.state.access = { ...ready, accessibility: false };
    press("return");
    await Promise.resolve();
    expect(frame()).toContain(`${Glyph.chevron}Open Accessibility settings`);
    press("escape");
    expect(await choice).toBeUndefined();
    expect(ui.opened).toEqual([]);
  });

  it("polls independently of an open settings dialog and still requires confirmation", async () => {
    const poll = Promise.withResolvers<Access>();
    const started = Promise.withResolvers<void>();
    const settings = Promise.withResolvers<void>();
    let calls = 0;
    let dialog: AbortSignal | undefined;
    const ui = fixture({
      recheckMs: 1,
      check() {
        if (++calls < 3) return Promise.resolve(blocked);
        started.resolve();
        return poll.promise;
      },
      open(_permission, signal) {
        dialog = signal;
        return settings.promise;
      },
    });
    const choice = ui.choose();
    await Promise.resolve();
    frame();
    press("return");
    await Promise.resolve();
    frame();
    press("return");
    await started.promise;
    press("r");
    expect(calls).toBe(3);
    poll.resolve(ready);
    await Promise.resolve();
    expect(frame()).toContain(`${Glyph.chevron}Turn on`);
    press("escape");
    expect(await choice).toBeUndefined();
    expect(dialog?.aborted).toBe(true);
    settings.resolve();
    await Promise.resolve();
    expect(host.hasMountedPanel()).toBe(false);
  });

  it("allows immediate shutdown before a check returns", async () => {
    const pending = Promise.withResolvers<Access>();
    const ui = fixture({ check: () => pending.promise });
    const choice = ui.choose(true);
    expect(frame()).not.toContain("Computer Use: On");
    expect(frame()).toContain(`${Glyph.chevron}Turn off`);
    press("return");
    expect(await choice).toBe(false);
    pending.resolve(ready);
    await Promise.resolve();
    expect(host.hasMountedPanel()).toBe(false);
  });

  it("reports On only with both grants and keeps shutdown available after revocation", async () => {
    const ui = fixture();
    const choice = ui.choose(true);
    await Promise.resolve();
    expect(frame()).toContain("Computer Use: On");
    ui.state.access = blocked;
    press("r");
    await Promise.resolve();
    expect(frame()).toContain("Computer Use: Blocked");
    press("return");
    expect(await choice).toBe(false);
  });

  it("fails closed on a check error and offers manual recovery on a settings error", async () => {
    let attempts = 0;
    const ui = fixture({
      async check() {
        if (++attempts === 1) throw new Error("internal detail");
        return blocked;
      },
      async open() {
        throw new Error("internal detail");
      },
    });
    const choice = ui.choose();
    await Promise.resolve();
    expect(frame()).toContain("Press r to retry");
    press("return");
    expect(attempts).toBe(1);
    press("r");
    await Promise.resolve();
    frame();
    press("return");
    await Promise.resolve();
    frame();
    press("return");
    await Promise.resolve();
    expect(frame()).toContain("Open System Settings manually");
    expect(frame()).not.toContain("internal detail");
    press("escape");
    expect(await choice).toBeUndefined();
  });

  it("wraps a narrow frame and disarms a hidden action until a resize", async () => {
    const ui = fixture();
    ui.state.access = { ...ready, screenRecording: false };
    const choice = ui.choose();
    await Promise.resolve();
    expect(frame(32)).toContain("Enlarge");
    press("return");
    expect(ui.checks).toHaveLength(1);
    frame();
    press("return");
    await Promise.resolve();
    expect(frame().replace(/\s+/g, " ")).toContain(
      `${Glyph.chevron}Open Screen Recording settings`,
    );
    rows = 10;
    press("return");
    expect(ui.opened).toEqual([]);
    const hidden = frame(22);
    expect(hidden).toContain("Enlarge");
    expect(hidden).not.toContain(Glyph.chevron);
    expect(hidden).not.toContain("Enter to select");
    press("return");
    expect(ui.opened).toEqual([]);
    rows = 24;
    expect(frame()).toContain(`${Glyph.chevron}Open Screen Recording settings`);
    press("return");
    expect(ui.opened).toEqual(["screenRecording"]);
    press("escape");
    expect(await choice).toBeUndefined();
  });

  it.each([
    "Esc",
    "Ctrl+C",
    "abort",
    "unmount",
  ])("cancels on %s and discards a late grant", async (exit) => {
    const pending = Promise.withResolvers<Access>();
    let signal: AbortSignal | undefined;
    const ui = fixture({
      check(current) {
        if (!signal) {
          signal = current;
          return Promise.resolve(ready);
        }
        return pending.promise;
      },
    });
    const choice = ui.choose();
    await Promise.resolve();
    frame();
    press("return");
    if (exit === "Esc") press("escape");
    if (exit === "Ctrl+C") press("c", { ctrl: true });
    if (exit === "abort") ui.abort.abort();
    if (exit === "unmount") host.unmount();
    expect(await choice).toBeUndefined();
    expect(signal?.aborted).toBe(true);
    pending.resolve(ready);
    await Promise.resolve();
    expect(overlayStore.getState().openStack).toEqual([]);
  });

  it("does not queue a decision for another host, a typist or a cancelled request", async () => {
    const ui = fixture();
    noteDraftKeystroke(false);
    expect(await ui.choose()).toBeUndefined();
    endTypingHold();
    host.unmount();
    expect(await ui.choose()).toBeUndefined();
    ui.abort.abort();
    expect(await ui.choose()).toBeUndefined();
    expect(ui.checks).toEqual([]);
    expect(overlayStore.getState().openStack).toEqual([]);
  });

  it("refuses competing panels and withdraws only its own entry when covered", async () => {
    const ui = fixture();
    const choice = ui.choose();
    expect(await ui.choose()).toBeUndefined();
    expect(ui.checks).toHaveLength(1);
    overlayStack.open("conversationFallback");
    expect(await choice).toBeUndefined();
    expect(overlayStore.getState().openStack.map((entry) => entry.name)).toEqual([
      "conversationFallback",
    ]);
    expect(await ui.choose()).toBeUndefined();
    overlayStack.closeTop();
    expect(focus.current()).toBeUndefined();
  });
});

it("persists painted choices across refresh and resize", async () => {
  const ui = fixture();
  const choice = ui.choose();
  await Promise.resolve();
  expect(frame()).toContain("anthropic/claude-haiku-5-5");
  expect(frame()).not.toContain("Gemini Computer Use");
  expect(frame()).not.toContain("google-cloud/gemini-helium");
  press("down");
  press("down");
  press("return");
  expect(ui.options.engine).toBe("default");
  expect(frame()).toContain("codex/sd-fast");
  rows = 40;
  press("return");
  expect(ui.options.engine).toBe("default");
  frame(120);
  press("return");
  expect(ui.options.engine).toBe("realtime");
  expect(frame(120)).toContain(`ChatGPT SkyDive ${Glyph.check}`);
  press("r");
  await Promise.resolve();
  expect(frame(120)).toContain(`ChatGPT SkyDive ${Glyph.check}`);
  expect(frame(120)).not.toContain("Control");
  press("escape");
  expect(await choice).toBeUndefined();
});

it("keeps access off when the selected engine is unavailable", async () => {
  const ui = fixture();
  ui.options.engine = "realtime";
  ui.options.realtime = {
    engine: "realtime",
    executor: { provider: "codex", model: "sd-fast" },
    usable: false,
    reason: "Sign in to Codex with ChatGPT, not an API key",
  };
  const choice = ui.choose();
  await Promise.resolve();
  expect(frame()).toContain("Sign in to Codex with ChatGPT");
  press("return");
  expect(ui.checks).toHaveLength(1);
  expect(frame()).toContain("Computer Use: Off");
  press("escape");
  expect(await choice).toBeUndefined();
});

it("confirms unobserved session quota on open so Session models can turn on", async () => {
  const confirmed: string[] = [];
  const ui = fixture({
    async confirmQuota(sessionId) {
      confirmed.push(sessionId);
      ui.options.default = {
        engine: "default",
        executor: { provider: "zai", model: "glm-5.3-flash" },
        usable: true,
      };
    },
  });
  ui.options.default = {
    engine: "default",
    executor: { provider: "zai", model: "glm-5.3-flash" },
    usable: false,
    reason: "Session models unavailable. Check /config and account quota.",
  };
  const choice = ui.choose();
  await Promise.resolve();
  await Promise.resolve();
  expect(confirmed).toEqual(["session"]);
  const view = frame();
  expect(view).toContain("zai/glm-5.3-flash");
  expect(view).not.toContain("Session models unavailable");
  press("return");
  expect(await choice).toBe(true);
});

it("fits every unavailable reason and a failed check in 80 columns", async () => {
  rows = 26;
  const ui = fixture({
    async check() {
      throw new Error("unavailable");
    },
  });
  ui.options.default = {
    ...ui.options.default,
    engine: "default",
    usable: false,
    reason: "Session models unavailable. Check /config and account quota.",
  };
  ui.options.realtime = {
    engine: "realtime",
    executor: { provider: "codex", model: "sd-fast" },
    usable: false,
    reason: "Sign in to Codex with ChatGPT, not an API key",
  };
  const choice = ui.choose();
  await Promise.resolve();
  const view = frame();
  expect(view).toContain("Session models unavailable");
  expect(view).toContain("Sign in to Codex with ChatGPT");
  expect(view).toContain("Press r to retry");
  press("down");
  press("down");
  frame();
  press("return");
  expect(ui.options.engine).toBe("default");
  press("escape");
  expect(await choice).toBeUndefined();
});

it("offers the realtime engine as ChatGPT SkyDive with its ChatGPT route", async () => {
  const ui = fixture();
  const choice = ui.choose();
  await Promise.resolve();
  expect(frame()).toContain("codex/sd-fast");
  press("down");
  press("down");
  frame();
  press("return");
  expect(ui.options.engine).toBe("realtime");
  expect(frame(120)).toContain(`ChatGPT SkyDive ${Glyph.check}`);
  press("escape");
  expect(await choice).toBeUndefined();
});

it("keeps the realtime engine closed without a ChatGPT sign-in", async () => {
  const ui = fixture();
  ui.options.realtime = {
    engine: "realtime",
    executor: { provider: "codex", model: "sd-fast" },
    usable: false,
    reason: "Sign in to Codex with ChatGPT, not an API key",
  };
  const choice = ui.choose();
  await Promise.resolve();
  expect(frame()).toContain("Sign in to Codex with ChatGPT, not an API key");
  press("down");
  press("down");
  frame();
  press("return");
  expect(ui.options.engine).toBe("default");
  press("escape");
  expect(await choice).toBeUndefined();
});
