import { describe, expect, it } from "bun:test";
import { ConnectionKeepalive, type KeepalivePolicy } from "../http2-keepalive.ts";
import { ManualClock } from "./manual-clock.ts";

const POLICY: KeepalivePolicy = {
  pingAfterSilenceMilliseconds: 30_000,
  pingTimeoutMilliseconds: 10_000,
  idleCloseMilliseconds: 300_000,
};

function watched() {
  const clock = new ManualClock();
  const done: string[] = [];
  const keepalive = new ConnectionKeepalive(
    POLICY,
    {
      ping: () => done.push(`ping@${clock.now()}`),
      giveUp: () => done.push(`giveUp@${clock.now()}`),
      closeIdle: () => done.push(`closeIdle@${clock.now()}`),
    },
    clock,
  );
  return { clock, done, keepalive };
}

describe("the keepalive of a kept connection", () => {
  it("pings once 30 s pass with a stream open and nothing read, and again 30 s after each answer", () => {
    const { clock, done, keepalive } = watched();
    keepalive.streamOpened();

    clock.advance(29_999);
    expect(done).toEqual([]);
    clock.advance(1);
    expect(done).toEqual(["ping@30000"]);

    clock.advance(5);
    keepalive.heard();
    clock.advance(30_000);
    expect(done).toEqual(["ping@30000", "ping@60005"]);
  });

  it("does not ping while the connection keeps reading", () => {
    const { clock, done, keepalive } = watched();
    keepalive.streamOpened();
    for (let second = 0; second < 120; second += 1) {
      clock.advance(1_000);
      keepalive.heard();
    }
    expect(done).toEqual([]);
  });

  it("gives the connection up when nothing is read for 10 s after a ping", () => {
    const { clock, done, keepalive } = watched();
    keepalive.streamOpened();

    clock.advance(30_000);
    clock.advance(9_999);
    expect(done).toEqual(["ping@30000"]);
    clock.advance(1);
    expect(done).toEqual(["ping@30000", "giveUp@40000"]);
    clock.advance(120_000);
    expect(done).toHaveLength(2);
  });

  it("sends no ping while no stream is open, and pings at once when the next stream opens", () => {
    const { clock, done, keepalive } = watched();
    keepalive.streamOpened();
    keepalive.heard();
    keepalive.streamClosed();

    clock.advance(120_000);
    expect(done).toEqual([]);

    keepalive.streamOpened();
    expect(done).toEqual(["ping@120000"]);
    clock.advance(10_000);
    expect(done).toEqual(["ping@120000", "giveUp@130000"]);
  });

  it("closes the connection after 5 minutes with no stream open, and never while one is", () => {
    const { clock, done, keepalive } = watched();
    keepalive.streamOpened();
    for (let second = 0; second < 600; second += 1) {
      clock.advance(1_000);
      keepalive.heard();
    }
    expect(done).toEqual([]);

    keepalive.streamClosed();
    clock.advance(299_999);
    expect(done).toEqual([]);
    clock.advance(1);
    expect(done).toEqual(["closeIdle@900000"]);
  });

  it("does nothing once stopped", () => {
    const { clock, done, keepalive } = watched();
    keepalive.streamOpened();
    keepalive.stop();
    clock.advance(600_000);
    keepalive.streamClosed();
    keepalive.streamOpened();
    expect(done).toEqual([]);
  });
});
