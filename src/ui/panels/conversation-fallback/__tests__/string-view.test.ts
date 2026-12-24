import { describe, expect, it } from "bun:test";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { createConversationFallbackPanel } from "@/ui/panels/conversation-fallback/string-view.ts";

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

function openPanel(candidates: readonly ProviderId[]) {
  const answers: Array<ProviderId | null> = [];
  const panel = createConversationFallbackPanel(() => {}, {
    sessionProvider: "anthropic",
    candidates,
    onDone: (choice) => answers.push(choice),
  });
  panel.mount?.({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => 40,
  });
  const shown = () => panel.render(110).map((line) => stripAnsi(line).trimEnd());
  return { panel, answers, shown };
}

describe("the first-time conversation provider question", () => {
  it("names the provider that will be used and confirms it on Enter", () => {
    const { panel, answers, shown } = openPanel(["codex"]);
    expect(shown().slice(1)).toEqual([
      "  Spoken conversation",
      "  Anthropic cannot hold a spoken conversation. Use Codex for spoken conversations from now on?",
      "",
      "  ❯ 1. Use Codex",
      "    2. Not now",
      "",
      "  Enter to confirm · Esc to cancel",
      "",
    ]);
    panel.handleKey(key("return"));
    expect(answers).toEqual(["codex"]);
  });

  it("offers each candidate when several qualify, and declines on Esc or Not now", () => {
    const several = openPanel(["codex", "xai"]);
    several.panel.handleKey(key("down"));
    expect(several.shown()[2]).toContain("Use xAI for spoken conversations");
    several.panel.handleKey(key("return"));
    expect(several.answers).toEqual(["xai"]);

    const escaped = openPanel(["codex"]);
    escaped.panel.handleKey(key("escape"));
    expect(escaped.answers).toEqual([null]);

    const notNow = openPanel(["codex"]);
    notNow.panel.handleKey(key("down"));
    notNow.panel.handleKey(key("return"));
    expect(notNow.answers).toEqual([null]);
  });
});
