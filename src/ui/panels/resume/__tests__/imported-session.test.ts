import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { markImported } from "@/engine/import/__tests__/ledger-fixture.ts";
import { archiveLine } from "@/engine/session/archive.ts";
import { fixtureSessionId, SessionStoreFixture } from "./session-store-fixture.ts";

let store: SessionStoreFixture;

beforeEach(() => {
  store = new SessionStoreFixture();
});

afterEach(() => store.close());

describe("resume panel rename", () => {
  test("refuses a session another process holds and writes nothing", async () => {
    const held = fixtureSessionId(1);
    const path = store.writeSession(held, "Held question");
    const pid = await store.holdElsewhere(held);
    const panel = store.mount();
    await panel.until((text) => text.includes("open in holder ·"));

    panel.press("r", { ctrl: true, sequence: "\u0012" });

    expect(panel.text()).toContain(`Open in holder (pid ${pid}); rename it there.`);
    expect(readFileSync(path, "utf8")).not.toContain("custom-title");
  });

  test("refuses an imported session", async () => {
    const imported = fixtureSessionId(1);
    store.writeSession(imported, "Imported question");
    markImported(process.cwd(), [imported]);
    const panel = store.mount();
    await panel.until((text) => text.includes("Imported question"));

    panel.press("r", { ctrl: true, sequence: "\u0012" });

    expect(panel.text()).toContain(
      "Imported sessions keep their name; rename the copy you continue.",
    );
  });
});

describe("resume panel row that is imported, archived and held", () => {
  test("leads with the holder at 60 columns and keeps every mark when wide", async () => {
    const id = fixtureSessionId(1);
    store.writeSession(id, "Every mark question", [archiveLine(id, true)]);
    markImported(process.cwd(), [id]);
    await store.holdElsewhere(id);
    const panel = store.mount();
    await panel.until((text) => text.includes("Ctrl+S to show archived"));
    panel.press("s", { ctrl: true });
    await panel.until((text) => text.includes("Every mark question"));

    const narrow = panel.rows(60).find((row) => row.includes("open in holder"));
    expect(narrow).toBeDefined();
    expect(narrow?.length).toBeLessThanOrEqual(60);
    expect(narrow).toMatch(/ago · open in holder · archived · imported/);
    const wide = panel.rows(140).find((row) => row.includes("open in holder"));
    expect(wide).toMatch(/· open in holder · archived · imported from .+ · HEAD · /);
  });
});
