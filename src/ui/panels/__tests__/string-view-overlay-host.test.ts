import { afterEach, describe, expect, it } from "bun:test";
import type { ErrorActionId, ErrorMeta } from "@/engine/transport/error-meta.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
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

const turnError: ErrorMeta = {
  source: "stream-retry",
  errorClass: "other",
  modal: true,
  retryable: false,
  title: "Something went wrong",
  summary: "The turn failed.",
  rawDetail: "",
  actions: [
    { id: "retry", label: "Retry" },
    { id: "cancel", label: "Cancel" },
  ],
};

const unsentInput: ErrorMeta = {
  ...turnError,
  source: "turn-loop",
  title: "Queued input was not sent",
  summary: "It is still queued.",
  actions: [{ id: "cancel", label: "Dismiss" }],
};

function mountedHost(): StringViewOverlayHost {
  const host = new StringViewOverlayHost();
  host.mount({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
  return host;
}

function shown(host: StringViewOverlayHost): string {
  return stripAnsi(host.render(120).join("\n"));
}

afterEach(() => {
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
});

describe("overlay host with a panel opened over one of the same kind", () => {
  for (const closingKey of ["return", "escape"]) {
    it(`shows the newer error and closes each with one ${closingKey}`, () => {
      const host = mountedHost();
      const actions: string[] = [];
      const record = (panel: string) => (id: ErrorActionId) => actions.push(`${panel}:${id}`);
      overlayStack.open("error", { meta: turnError, onAction: record("turn") });
      overlayStack.open("error", { meta: unsentInput, onAction: record("unsent") });

      expect(shown(host)).toContain("Queued input was not sent");
      host.handleKey(key(closingKey));
      expect(actions).toEqual(["unsent:cancel"]);
      expect(shown(host)).toContain("Something went wrong");

      host.handleKey(key("down"));
      host.handleKey(key(closingKey));
      expect(actions).toEqual(["unsent:cancel", "turn:cancel"]);
      expect(overlayStore.getState().openStack).toEqual([]);
      expect(host.render(120)).toEqual([]);
      host.unmount();
    });
  }
});
