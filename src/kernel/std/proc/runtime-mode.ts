export type RuntimeKind = "interactive" | "print" | "piped" | "acp" | null;

let current: RuntimeKind = null;

export function setRuntimeKind(k: RuntimeKind): void {
  current = k;
}

export function getRuntimeKind(): RuntimeKind {
  return current;
}
