import { describe, expect, it } from "bun:test";
import { TurnGuard } from "../turn/guard.ts";

describe("TurnGuard reservation ownership", () => {
  it("rejects a dispatcher without the reservation ticket", () => {
    const guard = new TurnGuard();
    const ticket = guard.reserve();
    expect(ticket).toBeTruthy();
    expect(guard.claim()).toBeNull();
    expect(guard.begin()).toBeNull();
    expect(guard.claim(ticket!)).toBe(ticket);
    expect(guard.begin(ticket!)).not.toBeNull();
  });

  it("does not let cancelled cleanup release a newer reservation", () => {
    const guard = new TurnGuard();
    const old = guard.reserve()!;
    guard.abort();
    const fresh = guard.reserve()!;
    guard.cancelReservation(old);
    expect(guard.claim(old)).toBeNull();
    expect(guard.begin(old)).toBeNull();
    expect(guard.claim(fresh)).toBe(fresh);
  });
});

describe("TurnGuard lifecycle", () => {
  it("begins idle and inactive", () => {
    const guard = new TurnGuard();
    expect(guard.active).toBe(false);
    expect(guard.generation).toBe(0);
  });

  it("begin() activates and returns a monotonically increasing generation", () => {
    const guard = new TurnGuard();
    const g1 = guard.begin();
    expect(g1).toBe(1);
    expect(guard.active).toBe(true);
    expect(guard.settle(g1!)).toBe(true);
    expect(guard.begin()).toBe(2);
  });

  it("settle() with the live generation ends the turn and returns true", () => {
    const guard = new TurnGuard();
    const gen = guard.begin()!;
    expect(guard.settle(gen)).toBe(true);
    expect(guard.active).toBe(false);
  });

  it("settle() with a stale generation is a no-op returning false", () => {
    const guard = new TurnGuard();
    const stale = guard.begin()!;
    guard.settle(stale);
    const live = guard.begin()!;
    expect(guard.settle(stale)).toBe(false);
    expect(guard.active).toBe(true); // the live turn is untouched
    expect(guard.settle(live)).toBe(true);
  });

  it("begin() while active returns null (concurrent-dispatch guard)", () => {
    const guard = new TurnGuard();
    guard.begin();
    expect(guard.begin()).toBe(null);
  });
});

describe("TurnGuard cancel race — the cancelled turn's finally is a no-op", () => {
  it("abort() bumps the generation so the in-flight turn's settle() returns false", () => {
    const guard = new TurnGuard();
    const generation = guard.begin()!; // turn dispatched

    guard.abort(); // user cancels mid-stream
    expect(guard.active).toBe(false);

    // the cancelled turn's deferred finally runs and tries to settle/resume —
    // it must see a mismatch and skip every resume decision.
    expect(guard.settle(generation)).toBe(false);
  });

  it("a fresh turn after abort gets a new generation and settles cleanly", () => {
    const guard = new TurnGuard();
    const cancelled = guard.begin()!;
    guard.abort();

    const fresh = guard.begin()!;
    expect(fresh).not.toBe(cancelled);
    expect(guard.settle(cancelled)).toBe(false); // cancelled finally still no-ops
    expect(guard.active).toBe(true);
    expect(guard.settle(fresh)).toBe(true);
  });

  it("abort() on an idle guard does nothing (no spurious generation bump)", () => {
    const guard = new TurnGuard();
    const before = guard.generation;
    guard.abort();
    expect(guard.generation).toBe(before);
    expect(guard.active).toBe(false);
  });

  it("models a cancel epoch a concurrent path can read without begin/settle", () => {
    const guard = new TurnGuard();
    guard.begin(); // a main turn is live
    const startGen = guard.generation; // a skill captures the epoch
    expect(guard.generation).toBe(startGen); // no cancel yet
    guard.abort(); // user cancels
    expect(guard.generation).not.toBe(startGen); // the skill detects the cancel
  });
});

describe("TurnGuard reservations", () => {
  it("holds an exclusive ticket and promotes it to a generation", () => {
    const guard = new TurnGuard();
    const ticket = guard.claim()!;
    expect(guard.active).toBe(true);
    expect(guard.reserve()).toBeNull();
    expect(guard.claim(ticket)).toBe(ticket);
    expect(guard.begin(ticket)).toBe(1);
    expect(guard.settle(1)).toBe(true);
  });
  it("releases only its own pending ticket", () => {
    const guard = new TurnGuard();
    const ticket = guard.reserve()!;
    guard.cancelReservation(ticket);
    expect(guard.active).toBe(false);
    const next = guard.claim()!;
    const generation = guard.begin(next)!;
    guard.cancelReservation(next);
    expect(guard.active).toBe(true);
    expect(guard.settle(generation)).toBe(true);
  });
});

describe("TurnGuard.afterTurn() — conversation edits wait for the live turn", () => {
  it("runs the work at once when no turn is running", async () => {
    const guard = new TurnGuard();
    const ran: string[] = [];
    await guard.afterTurn(async () => {
      ran.push("idle");
    });
    expect(guard.reserve()).toBeTruthy();
    await guard.afterTurn(async () => {
      ran.push("dispatching");
    });
    expect(ran).toEqual(["idle", "dispatching"]);
  });

  it("holds the work while a turn runs and releases it in order when the turn settles", async () => {
    const guard = new TurnGuard();
    const gen = guard.begin()!;
    const ran: string[] = [];
    await guard.afterTurn(async () => {
      ran.push("first");
    });
    await guard.afterTurn(async () => {
      ran.push("second");
    });
    expect(ran).toEqual([]);
    expect(guard.settle(gen)).toBe(true);
    expect(ran).toEqual(["first", "second"]);
  });

  it("releases a cancelled turn's held work from that turn's settle, not from the cancel", async () => {
    const guard = new TurnGuard();
    const gen = guard.begin()!;
    const ran: string[] = [];
    await guard.afterTurn(async () => {
      ran.push("held");
    });
    guard.abort();
    expect(ran).toEqual([]);
    expect(guard.settle(gen)).toBe(false);
    expect(ran).toEqual(["held"]);
  });

  it("keeps held work for a turn that began before the cancelled one settled", async () => {
    const guard = new TurnGuard();
    const cancelled = guard.begin()!;
    const ran: string[] = [];
    await guard.afterTurn(async () => {
      ran.push("held");
    });
    guard.abort();
    const next = guard.begin()!;
    expect(guard.settle(cancelled)).toBe(false);
    expect(ran).toEqual([]);
    expect(guard.settle(next)).toBe(true);
    expect(ran).toEqual(["held"]);
  });

  it("runs the remaining held work when one piece fails", async () => {
    const guard = new TurnGuard();
    const gen = guard.begin()!;
    const ran: string[] = [];
    await guard.afterTurn(async () => {
      throw new Error("write failed");
    });
    await guard.afterTurn(async () => {
      ran.push("after");
    });
    guard.settle(gen);
    await Promise.resolve();
    expect(ran).toEqual(["after"]);
  });
});
