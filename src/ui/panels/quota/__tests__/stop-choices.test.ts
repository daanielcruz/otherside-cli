import { describe, expect, it } from "bun:test";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { createQuotaPanel } from "../string-view.ts";

const key = (name: string, sequence?: string): KeyEventData => ({
  kind: "key",
  name,
  fn: false,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence,
  raw: undefined,
  isPasted: false,
});

function text(panel: ReturnType<typeof createQuotaPanel>): string {
  return panel.render(80).map(stripAnsi).join("\n");
}

describe("the quota stop", () => {
  it("offers switching model or waiting for the reset, and never another model by itself", () => {
    let switched = 0;
    let dismissed = 0;
    const panel = createQuotaPanel(() => {}, {
      onSwitchModel: () => switched++,
      onDismiss: () => dismissed++,
      backup: { label: "GPT-6 Astra · Codex", onContinue: () => {} },
    } as never);
    expect(text(panel)).toContain("1. Switch model");
    expect(text(panel)).toContain("2. Stop and wait for limit to reset");
    expect(text(panel)).not.toContain("Continue on");
    panel.handleKey(key("1", "1"));
    expect(switched).toBe(1);
    panel.handleKey(key("2", "2"));
    expect(dismissed).toBe(1);
  });
});
