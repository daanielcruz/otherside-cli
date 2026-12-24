import { afterEach, describe, expect, it } from "bun:test";
import { appStore } from "@/store/app-store/index.ts";
import { selectRightRegionView } from "@/store/app-store/slices/right-region.ts";
import type { AppState } from "@/store/app-store/types.ts";
import { publishSessionBadges } from "@/store/subscribers/session-badges.ts";

const initialAppState: AppState = appStore.getState();

afterEach(() => {
  appStore.setState(() => initialAppState);
});

function badge(): { key: string; text: string; tone: string; bold: boolean } | undefined {
  const view = selectRightRegionView(appStore.getState().rightRegion, Date.now(), "statusbar");
  const shown = view.persistent.find((segment) => segment.key !== "tokens");
  return shown && { key: shown.key, text: shown.text, tone: shown.tone, bold: shown.bold };
}

describe("session badges", () => {
  it("names a remote session while it connects and once it is active", () => {
    publishSessionBadges("connecting");
    expect(badge()?.text).toBe("Remote Session connecting...");
    expect(badge()?.tone).toBe("warning");

    publishSessionBadges("active");
    expect(badge()?.text).toBe("Remote Session active");
    expect(badge()?.tone).toBe("success");
  });

  it("clears the badge once nothing outside is attached", () => {
    publishSessionBadges("active");
    publishSessionBadges("disconnected");
    expect(badge()).toBeUndefined();
  });
});
