import { expect, test } from "bun:test";
import { SettledScrollbackArchive } from "@/ui/transcript/scrollback-archive.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";

const kept: SettledEntry[] = [{ kind: "user", text: "question" }];
const last: SettledEntry = { kind: "assistant", text: "dropped reply" };

function setup() {
  const archive = new SettledScrollbackArchive();
  archive.setSettled([...kept, last]);
  const original = archive.snapshot(40, "compact");
  return { archive, original };
}

test("a cut to an exact prefix regenerates the kept rows, then appends normally", () => {
  const { archive, original } = setup();
  archive.setSettled(kept);
  const batch = archive.takeBatch(40, "compact");
  if (batch.mode !== "reflow") throw new Error("expected a reflow batch");
  expect(batch.rows.length).toBeLessThan(original.length);
  expect(batch.rows).toEqual(original.slice(0, batch.rows.length));
  expect(archive.takeBatch(40, "compact")).toEqual({ mode: "idle" });
  archive.setSettled([...kept, { kind: "assistant", text: "replacement" }]);
  const appended = archive.takeBatch(40, "compact");
  if (appended.mode !== "add") throw new Error("expected a normal append after the cut");
  expect(appended.rows.join(" ")).toContain("replacement");
  expect(appended.rows.join(" ")).not.toContain("dropped");
});

test("clear and a changed prefix remain real reflows", () => {
  const { archive } = setup();
  archive.setSettled([{ kind: "user", text: "different" }]);
  expect(archive.takeBatch(40, "compact").mode).toBe("reflow");
  archive.setSettled([]);
  expect(archive.takeBatch(40, "compact")).toEqual({ mode: "reflow", rows: [] });
});

test("a cut after a width change regenerates at the new width", () => {
  const { archive } = setup();
  expect(archive.prepareScrollbackResize(30, 1)).toBeDefined();
  archive.setSettled(kept);
  const batch = archive.takeBatch(30, "compact");
  if (batch.mode !== "reflow") throw new Error("expected a reflow batch");
  expect(batch.rows.join(" ")).not.toContain("dropped");
});
