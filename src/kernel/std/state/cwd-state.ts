let trackedCwd: string = process.cwd();
const listeners = new Set<() => void>();

export function subscribeTrackedCwd(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTrackedCwd(): string {
  return trackedCwd;
}

export function setTrackedCwd(value: string): void {
  if (trackedCwd === value) return;
  trackedCwd = value;
  for (const listener of listeners) listener();
}
