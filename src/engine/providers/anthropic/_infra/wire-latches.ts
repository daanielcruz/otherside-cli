import { type SessionSignIn, signInKey } from "@/engine/accounts/session-sign-in.ts";

// Sticky-on latches for wire fingerprint beta headers, one set per sign-in.
// Once a beta is first activated, keep sending the header from then on so toggles do not bust the prompt cache.

const fastModeLatched = new Set<string>();
const afkLatched = new Set<string>();

function latchKey(signIn: SessionSignIn | null): string {
  return signIn === null ? "" : signInKey(signIn);
}

export function latchFastModeIf(signIn: SessionSignIn | null, active: boolean): boolean {
  const key = latchKey(signIn);
  if (active) fastModeLatched.add(key);
  return fastModeLatched.has(key);
}

export function getFastModeLatched(signIn: SessionSignIn | null): boolean {
  return fastModeLatched.has(latchKey(signIn));
}

export function latchAfkIf(signIn: SessionSignIn | null, active: boolean): boolean {
  const key = latchKey(signIn);
  if (active) afkLatched.add(key);
  return afkLatched.has(key);
}

export function getAfkLatched(signIn: SessionSignIn | null): boolean {
  return afkLatched.has(latchKey(signIn));
}

export function _resetWireLatchesForTests(): void {
  fastModeLatched.clear();
  afkLatched.clear();
}
