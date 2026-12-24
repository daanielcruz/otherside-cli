import { afterEach, describe, expect, it } from "bun:test";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { InlineRowPainter } from "@/terminal-runtime/string-view/row-emitter.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { FolderTrustSituation } from "@/ui/panels/folder-trust/content.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";

const WIDTH = 80;
const HEIGHT = 60;
const CTRL_C: KeyEventData = {
  kind: "key",
  fn: false,
  name: "c",
  ctrl: true,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: undefined,
  raw: undefined,
  isPasted: false,
};

afterEach(() => {
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
});

function hostWithQuestion(situation: FolderTrustSituation): StringViewOverlayHost {
  const host = new StringViewOverlayHost();
  host.mount({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => HEIGHT,
  });
  overlayStack.open("folderTrust", {
    folder: "/work/projects/sample-app",
    situation,
    items: [],
    onDone: () => {},
  });
  return host;
}

/** Paints the host's frame and returns the 1-based screen row the cursor was left on. */
function paint(painter: InlineRowPainter, host: StringViewOverlayHost): number | null {
  const rows = host.render(WIDTH);
  painter.emitFrame(rows, { width: WIDTH, height: HEIGHT, caret: host.caret(WIDTH) });
  return painter.parkedScreenRow();
}

describe("the cursor under the folder trust question at start", () => {
  it("waits on the frame's last row after the exit key redraws the hint above it", () => {
    const host = hostWithQuestion("start");
    const painter = new InlineRowPainter();
    paint(painter, host);

    host.handleKey(CTRL_C);
    const rows = host.render(WIDTH).map((row) => stripAnsi(row).trimEnd());
    const parked = paint(painter, host);

    expect(rows.at(-2)).toBe(" Press Ctrl-C again to exit");
    expect(parked).toBe(rows.length);
    host.unmount();
  });

  it("is not placed by the question asked on /cd, which the session outlives", () => {
    const host = hostWithQuestion("move");

    expect(host.caret(WIDTH)).toBeNull();
    host.unmount();
  });
});
