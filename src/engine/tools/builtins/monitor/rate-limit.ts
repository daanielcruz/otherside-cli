/**
 * A bucket of `capacity` tokens that regains one token every `refillMs`. It
 * keeps no timer: what has refilled is worked out from the clock on each take.
 */
export interface TokenBucket {
  tryTake(): boolean;
}

export function createTokenBucket(
  capacity: number,
  refillMs: number,
  now: () => number = Date.now,
): TokenBucket {
  let tokens = capacity;
  let refilledAt = now();

  const refill = (): void => {
    const gained = Math.floor((now() - refilledAt) / refillMs);
    if (gained <= 0) return;
    tokens = Math.min(capacity, tokens + gained);
    refilledAt += gained * refillMs;
  };

  return {
    tryTake(): boolean {
      refill();
      if (tokens === 0) return false;
      tokens -= 1;
      return true;
    },
  };
}
