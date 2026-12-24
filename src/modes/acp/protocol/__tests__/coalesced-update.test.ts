import { expect, test } from "bun:test";
import { CoalescedUpdate } from "../coalesced-update.ts";

test("coalesces a burst into one deferred publication and accepts the next burst", async () => {
  let publications = 0;
  const updates = new CoalescedUpdate(() => {
    publications++;
  });
  try {
    for (let delta = 0; delta < 100; delta++) updates.schedule();
    expect(publications).toBe(0);
    await Bun.sleep(60);
    expect(publications).toBe(1);
    updates.schedule();
    await Bun.sleep(60);
    expect(publications).toBe(2);
  } finally {
    updates.close();
  }
});

test("discards pending publication and rejects new schedules after close", async () => {
  let publications = 0;
  const updates = new CoalescedUpdate(() => {
    publications++;
  });
  updates.schedule();
  updates.close();
  updates.schedule();
  await Bun.sleep(60);
  expect(publications).toBe(0);
});
