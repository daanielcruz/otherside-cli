import { describe, expect, it } from "bun:test";
import {
  _resetBackgroundTaskProviderForTests,
  registerBackgroundTaskProvider,
  subscribeBackgroundTaskCompletion,
} from "@/kernel/channels/background-tasks.ts";

describe("background task kernel channel", () => {
  it("throws a clear error before registration", () => {
    _resetBackgroundTaskProviderForTests();

    expect(() => subscribeBackgroundTaskCompletion(() => {})).toThrow(
      "Background task provider is not registered",
    );
  });

  it("subscribes through the registered provider", () => {
    _resetBackgroundTaskProviderForTests();
    let subscribed = 0;
    registerBackgroundTaskProvider({
      subscribeCompletion: () => {
        subscribed += 1;
        return () => {};
      },
    });

    const unsub = subscribeBackgroundTaskCompletion(() => {});
    expect(subscribed).toBe(1);
    unsub();
  });
});
