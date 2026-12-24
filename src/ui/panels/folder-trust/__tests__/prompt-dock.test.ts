import { afterEach, describe, expect, it } from "bun:test";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { FRAME_BOTTOM_MARGIN } from "@/ui/chrome/string-view-chrome-region.ts";
import { StringViewPromptDock } from "@/ui/chrome/string-view-prompt-dock.ts";

function dockWithPrompt(): StringViewPromptDock {
  const dock = new StringViewPromptDock();
  dock.addChild({ render: () => ["❯ draft"] });
  return dock;
}

afterEach(() => {
  while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
});

describe("the prompt under the folder trust question", () => {
  it("gives its rows up while the question is open and takes them back after", () => {
    const dock = dockWithPrompt();
    expect(dock.render(80)).toEqual(["❯ draft"]);

    overlayStack.open("folderTrust");
    expect(dock.render(80)).toEqual([...FRAME_BOTTOM_MARGIN]);

    overlayStack.closeTop();
    expect(dock.render(80)).toEqual(["❯ draft"]);
  });

  it("stays for an overlay that is not a question", () => {
    const dock = dockWithPrompt();

    overlayStack.open("exit");

    expect(dock.render(80)).toEqual(["❯ draft"]);
  });
});
