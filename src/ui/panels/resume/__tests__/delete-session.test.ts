import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureSessionId, SessionStoreFixture } from "./session-store-fixture.ts";

let store: SessionStoreFixture;

beforeEach(() => {
  store = new SessionStoreFixture();
});

afterEach(() => store.close());

describe("resume panel delete", () => {
  test("asks first, then removes the session and its files and drops the row", async () => {
    const doomed = fixtureSessionId(1);
    const kept = fixtureSessionId(2);
    store.writeSession(doomed, "Doomed question");
    store.writeSession(kept, "Kept question");
    mkdirSync(join(store.projectDir, doomed, "subagents"), { recursive: true });
    writeFileSync(join(store.projectDir, doomed, "subagents", "agent-fixture.jsonl"), "{}\n");
    const panel = store.mount();
    await panel.until((text) => text.includes("Doomed question") && text.includes("Kept question"));
    if (!panel.rows().some((row) => row.includes("❯ Doomed question"))) panel.press("down");
    expect(panel.rows().some((row) => row.includes("❯ Doomed question"))).toBe(true);

    panel.press("d", { ctrl: true });
    expect(panel.text()).toContain("Delete this session and its files for good?");
    expect(existsSync(join(store.projectDir, `${doomed}.jsonl`))).toBe(true);

    panel.press("return");
    await panel.until((text) => !text.includes("Doomed question"));
    // The row can go as soon as its transcript does; the session's folder goes after it.
    while (existsSync(join(store.projectDir, doomed))) await Bun.sleep(5);

    expect(readdirSync(store.projectDir)).toEqual([`${kept}.jsonl`]);
    expect(panel.text()).toContain("Kept question");
  });

  test("Esc keeps the session", async () => {
    const kept = fixtureSessionId(1);
    store.writeSession(kept, "Kept question");
    const panel = store.mount();
    await panel.until((text) => text.includes("Kept question"));

    panel.press("d", { ctrl: true });
    panel.press("escape");

    expect(panel.text()).not.toContain("Delete");
    expect(readdirSync(store.projectDir)).toEqual([`${kept}.jsonl`]);
  });

  test("refuses a session another process holds and keeps it", async () => {
    const held = fixtureSessionId(1);
    store.writeSession(held, "Held question");
    const pid = await store.holdElsewhere(held);
    const panel = store.mount();
    await panel.until((text) => text.includes("open in holder ·"));

    panel.press("d", { ctrl: true });
    panel.press("return");
    await panel.until((text) => text.includes("close it first"));

    expect(panel.text()).toContain(`Open in holder (pid ${pid}); close it first.`);
    expect(existsSync(join(store.projectDir, `${held}.jsonl`))).toBe(true);
  });
});
