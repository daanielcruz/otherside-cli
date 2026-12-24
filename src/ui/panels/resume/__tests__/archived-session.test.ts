import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { archiveLine } from "@/engine/session/archive.ts";
import { fixtureSessionId, SessionStoreFixture } from "./session-store-fixture.ts";

let store: SessionStoreFixture;

beforeEach(() => {
  store = new SessionStoreFixture();
});

afterEach(() => store.close());

describe("resume panel with an archived session", () => {
  test("hides it until Ctrl+S shows it, marked archived", async () => {
    const archived = fixtureSessionId(1);
    store.writeSession(fixtureSessionId(2), "Kept question");
    store.writeSession(archived, "Archived question", [archiveLine(archived, true)]);
    const panel = store.mount();

    const listed = await panel.until(
      (text) => text.includes("Kept question") && text.includes("Ctrl+S to show archived"),
    );
    expect(listed).not.toContain("Archived question");

    panel.press("s", { ctrl: true });
    const shown = panel.text();
    expect(shown).toContain("Archived question");
    expect(shown).toMatch(/· archived/);
    expect(shown).toContain("Ctrl+S to hide archived");
  });

  test("shows a session whose last archive line takes the archive back", async () => {
    const restored = fixtureSessionId(1);
    store.writeSession(restored, "Restored question", [
      archiveLine(restored, true),
      archiveLine(restored, false),
    ]);
    const panel = store.mount();

    const listed = await panel.until((text) => text.includes("Restored question"));
    expect(listed).not.toContain("archived");
  });
});
