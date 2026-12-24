import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureSessionId, SessionStoreFixture } from "./session-store-fixture.ts";

let store: SessionStoreFixture;

beforeEach(() => {
  store = new SessionStoreFixture();
});

afterEach(() => store.close());

describe("resume panel with a session another process holds", () => {
  test("names the holder and offers to continue in a copy, leaving the session untouched", async () => {
    const source = fixtureSessionId(1);
    const sourcePath = store.writeSession(source, "Fixture question");
    const before = readFileSync(sourcePath, "utf8");
    const pid = await store.holdElsewhere(source);
    const resumed: string[] = [];
    let opened: () => void = () => {};
    const resumeCalled = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const panel = store.mount({
      onResumeSession: (id) => {
        resumed.push(id);
        opened();
      },
    });

    await panel.until((text) => text.includes("open in holder ·"));
    panel.press("return");
    expect(panel.text()).toContain(`Open in holder (pid ${pid}). Continue in a copy?`);
    panel.press("return");
    await resumeCalled;

    const [copy] = resumed;
    expect(copy).toBeDefined();
    expect(copy).not.toBe(source);
    expect(readFileSync(sourcePath, "utf8")).toBe(before);
    const copied = readFileSync(join(store.projectDir, `${copy}.jsonl`), "utf8");
    expect(copied).toContain("Fixture question");
    expect(copied).toContain("Fixture answer");
  });

  test("Esc leaves the offer without making a copy", async () => {
    const source = fixtureSessionId(1);
    store.writeSession(source, "Fixture question");
    const pid = await store.holdElsewhere(source);
    const panel = store.mount({ onResumeSession: () => {} });

    await panel.until((text) => text.includes("open in holder ·"));
    panel.press("return");
    panel.press("escape");

    expect(panel.text()).not.toContain("Continue in a copy?");
    expect(readdirSync(store.projectDir)).toEqual([`${source}.jsonl`]);
  });
});
