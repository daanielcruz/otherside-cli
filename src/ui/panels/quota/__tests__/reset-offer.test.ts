import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type {
  UsageReset,
  UsageResetOutcome,
  UsageResetResult,
  UsageResetStatus,
} from "@/engine/contract/usage-resets.ts";
import { USAGE_RESET_OUTCOMES } from "@/engine/contract/usage-resets.ts";
import {
  readResetStatus,
  resetUsageResetsForTests,
  setUsageResetsForTests,
  USAGE_RESET_MESSAGES,
} from "@/engine/session/usage/resets.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { formatUsageResetText } from "@/ui/panels/usage/data.ts";
import { createQuotaPanel, type QuotaOverlayProps } from "../string-view.ts";

const FIVE_HOUR: UsageReset = {
  id: "fixture-five-hour",
  label: "5-hour reset",
  refills: "5-hour limit",
  left: 2,
  expiresAtEpochMs: Date.parse("2099-03-04T00:00:00.000Z"),
  usable: true,
};
const WEEKLY: UsageReset = {
  id: "fixture-weekly",
  label: "weekly reset",
  refills: "5-hour and weekly limits",
  left: 1,
  usable: false,
  note: "Usable once you reach a limit it refills.",
};
const { expiresAtEpochMs: _expiry, ...NO_EXPIRY } = FIVE_HOUR;
const UNTIL = formatUsageResetText("2099-03-04T00:00:00.000Z", true, true);
const RESET_CHOICE = `Use a 5-hour reset (2 left, until ${UNTIL})`;

const key = (name: string, extra: Partial<KeyEventData> = {}): KeyEventData => ({
  kind: "key",
  name,
  fn: false,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: undefined,
  raw: undefined,
  isPasted: false,
  ...extra,
});
const digit = (value: string) => key(value, { sequence: value });
const ctrlC = key("c", { ctrl: true });

let status: UsageResetStatus | null = null;
let performs: { id: string; attempt: string }[] = [];
let statusReads: { atLimit: boolean }[] = [];
let answer: () => Promise<UsageResetResult> = async () => ({ outcome: "reset", message: "" });
let notices: [string, string][] = [];
let panel: StringViewPanel | undefined;

beforeEach(() => {
  resetUsageResetsForTests();
  status = null;
  performs = [];
  statusReads = [];
  notices = [];
  answer = async () => ({ outcome: "reset", message: "" });
  recordPanelCommitRef.current = (command, feedback) => {
    notices.push([command, feedback]);
  };
  setUsageResetsForTests("xai", {
    ready: () => true,
    status: async (input) => {
      statusReads.push(input);
      return status;
    },
    perform: (input) => {
      performs.push(input);
      return answer();
    },
  });
});

afterEach(() => {
  panel?.unmount?.();
  panel = undefined;
  resetUsageResetsForTests();
  recordPanelCommitRef.current = () => {};
});

/**
 * A spent reset reads the usage again before the panel closes, which reads the stored
 * sign-ins and takes as long as the disk does: wait for what is asserted rather than for
 * a fixed time.
 */
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; !done() && waited < 1_000; waited += 5) await Bun.sleep(5);
}

async function known(next: UsageResetStatus | null): Promise<void> {
  status = next;
  await readResetStatus("xai", { atLimit: true });
}

function open(props: QuotaOverlayProps = { provider: "xai" }): {
  panel: StringViewPanel;
  dismissed: () => number;
} {
  let dismissed = 0;
  const surface = createQuotaPanel(() => {}, { onDismiss: () => dismissed++, ...props });
  surface.mount?.({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => 30,
  });
  panel = surface;
  return { panel: surface, dismissed: () => dismissed };
}

function text(surface: StringViewPanel, width = 120): string {
  return surface
    .render(width)
    .map((line) => stripAnsi(line).trimEnd())
    .join("\n");
}

function choices(surface: StringViewPanel): string[] {
  return text(surface)
    .split("\n")
    .flatMap((line) => line.match(/\d\. .*/) ?? []);
}

describe("the reset choice at a quota stop", () => {
  it("is not offered while the status is unknown", () => {
    expect(choices(open().panel)).toEqual([
      "1. Switch model",
      "2. Stop and wait for limit to reset",
    ]);
  });

  it("is not offered when none are left", async () => {
    await known({ available: 0, resets: [] });
    expect(text(open().panel)).not.toContain("Use a");
  });

  it("is not offered when the first offer cannot be used now", async () => {
    await known({ available: 3, resets: [WEEKLY, FIVE_HOUR] });
    expect(text(open().panel)).not.toContain("Use a");
  });

  it("is not offered at a delegated agent's stop", async () => {
    await known({ available: 3, resets: [FIVE_HOUR, WEEKLY] });
    const { panel: surface } = open({});
    expect(text(surface)).not.toContain("Use a");
  });

  it("comes first, and omits the expiry the offer does not have", async () => {
    await known({ available: 1, resets: [{ ...NO_EXPIRY, left: 1 }] });
    expect(choices(open().panel)).toEqual([
      "1. Use a 5-hour reset (1 left)",
      "2. Switch model",
      "3. Stop and wait for limit to reset",
    ]);
  });

  it("joins at the end when the status lands after the panel opened, keeping every number", async () => {
    let switched = 0;
    const { panel: surface } = open({ provider: "xai", onSwitchModel: () => switched++ });
    expect(choices(surface)).toHaveLength(2);
    await known({ available: 3, resets: [FIVE_HOUR, WEEKLY] });
    expect(choices(surface)).toEqual([
      "1. Switch model",
      "2. Stop and wait for limit to reset",
      `3. ${RESET_CHOICE}`,
    ]);
    surface.handleKey(digit("1"));
    expect(switched).toBe(1);
    surface.handleKey(digit("3"));
    expect(text(surface)).toContain("Use a 5-hour reset?");
  });
});

describe("the reset confirmation", () => {
  async function confirming(resets: UsageReset[] = [FIVE_HOUR, WEEKLY]) {
    await known({ available: 3, resets });
    const opened = open();
    opened.panel.handleKey(digit("1"));
    return opened;
  }

  it("says what it refills and spends, and starts on Keep it", async () => {
    const { panel: surface } = await confirming();
    const frame = text(surface);
    expect(frame).toContain("Use a 5-hour reset?");
    expect(frame).toContain("Refills your 5-hour limit now. This uses 1 of your 2.");
    expect(frame).toContain("❯ Keep it");
    expect(frame).not.toContain("❯ Use it");
  });

  it("says when it is the last one", async () => {
    const { panel: surface } = await confirming([{ ...FIVE_HOUR, left: 1 }]);
    expect(text(surface)).toContain("Refills your 5-hour limit now. This uses your last one.");
  });

  it("returns to the list and spends nothing on Keep it, Escape or Ctrl+C", async () => {
    const { panel: surface, dismissed } = await confirming();
    for (const leave of [key("return"), key("escape"), ctrlC]) {
      expect(text(surface)).toContain("Use a 5-hour reset?");
      surface.handleKey(leave);
      expect(choices(surface)[0]).toBe(`1. ${RESET_CHOICE}`);
      surface.handleKey(digit("1"));
    }
    expect(performs).toEqual([]);
    expect(dismissed()).toBe(0);
  });

  it("does not take a number, so a repeated press cannot spend", async () => {
    const { panel: surface } = await confirming();
    surface.handleKey(digit("1"));
    surface.handleKey(digit("2"));
    expect(performs).toEqual([]);
    expect(text(surface)).toContain("❯ Keep it");
  });

  it("uses it once however often Enter is pressed, shows the wait, then closes with the outcome", async () => {
    let release!: () => void;
    answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ outcome: "reset", message: "" });
      });
    const { panel: surface, dismissed } = await confirming();
    surface.handleKey(key("down"));
    surface.handleKey(key("return"));
    surface.handleKey(key("return"));
    surface.handleKey(key("escape"));
    await Bun.sleep(0);
    expect(text(surface)).toContain("Using a 5-hour reset…");
    expect(performs).toHaveLength(1);
    release();
    await until(() => dismissed() > 0);
    expect(performs).toHaveLength(1);
    expect(dismissed()).toBe(1);
    expect(notices).toEqual([["usage", USAGE_RESET_MESSAGES.reset]]);
  });

  it("reads the count again after a reset", async () => {
    const { panel: surface } = await confirming();
    surface.handleKey(key("down"));
    surface.handleKey(key("return"));
    await until(() => statusReads.at(-1)?.atLimit === false);
    expect(statusReads.at(-1)).toEqual({ atLimit: false });
  });

  for (const outcome of USAGE_RESET_OUTCOMES) {
    it(`records the ${outcome} sentence`, async () => {
      answer = async () => ({ outcome: outcome as UsageResetOutcome, message: "" });
      const { panel: surface } = await confirming();
      surface.handleKey(key("tab"));
      surface.handleKey(key("return"));
      await until(() => notices.length > 0);
      expect(notices).toEqual([["usage", USAGE_RESET_MESSAGES[outcome]]]);
    });
  }

  it("records a sentence the provider gave instead of the default", async () => {
    answer = async () => ({ outcome: "not_needed", message: "Fixture provider sentence." });
    const { panel: surface } = await confirming();
    surface.handleKey(key("down"));
    surface.handleKey(key("return"));
    await until(() => notices.length > 0);
    expect(notices).toEqual([["usage", "Fixture provider sentence."]]);
  });

  it("closes on Ctrl+C while the request runs, and still records how it ended", async () => {
    let release!: () => void;
    answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ outcome: "unconfirmed", message: "" });
      });
    const { panel: surface, dismissed } = await confirming();
    surface.handleKey(key("down"));
    surface.handleKey(key("return"));
    await Bun.sleep(0);
    surface.handleKey(ctrlC);
    expect(dismissed()).toBe(1);
    surface.unmount?.();
    release();
    await until(() => notices.length > 0);
    expect(dismissed()).toBe(1);
    expect(performs).toHaveLength(1);
    expect(notices).toEqual([["usage", USAGE_RESET_MESSAGES.unconfirmed]]);
  });

  it("returns to the list without the choice when the offer goes away", async () => {
    const { panel: surface } = await confirming();
    await known({ available: 1, resets: [WEEKLY] });
    expect(choices(surface)).toEqual(["1. Switch model", "2. Stop and wait for limit to reset"]);
    expect(performs).toEqual([]);
  });
});

describe("the quota stop frame", () => {
  const offer = NO_EXPIRY;

  it("draws the list and the confirmation at 80 columns", async () => {
    await known({ available: 2, resets: [offer] });
    const { panel: surface } = open({ provider: "xai" });
    expect(text(surface, 80)).toBe(
      [
        "─".repeat(80),
        "  What do you want to do?",
        "",
        "  ❯ 1. Use a 5-hour reset (2 left)",
        "    2. Switch model",
        "    3. Stop and wait for limit to reset",
        "",
        "  Enter confirm · Esc cancel",
        "",
      ].join("\n"),
    );
    surface.handleKey(digit("1"));
    expect(text(surface, 80)).toBe(
      [
        "─".repeat(80),
        "  Use a 5-hour reset?",
        "",
        "  Refills your 5-hour limit now. This uses 1 of your 2.",
        "",
        "  ❯ Keep it",
        "    Use it",
        "",
        "  Enter confirm · Esc keep it",
        "",
      ].join("\n"),
    );
  });

  it("wraps the confirmation at a narrow width", async () => {
    await known({ available: 2, resets: [offer] });
    const { panel: surface } = open();
    surface.handleKey(digit("1"));
    expect(text(surface, 32)).toBe(
      [
        "─".repeat(32),
        "  Use a 5-hour reset?",
        "",
        "  Refills your 5-hour limit",
        "  now. This uses 1 of your 2.",
        "",
        "  ❯ Keep it",
        "    Use it",
        "",
        "  Enter confirm · Esc keep it",
        "",
      ].join("\n"),
    );
  });
});
