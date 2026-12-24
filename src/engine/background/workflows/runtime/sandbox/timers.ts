import {
  formatWorkflowError,
  wrapSyncForVm,
} from "@/engine/background/workflows/runtime/sandbox/errors.ts";

export interface WorkflowCancellableTimers {
  setTimeout: (callback: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
  bindVMInvoke: (invoke: (callback: () => void) => void) => void;
  dispose: () => void;
}

export function createCancellableTimers(
  signal?: AbortSignal,
  onCallbackError?: (message: string) => void,
): WorkflowCancellableTimers {
  const handles = new Map<number, ReturnType<typeof setTimeout>>();
  let sequence = 0;
  let disposed = false;
  let invoke = (callback: () => void): void => callback();
  const clearAll = (): void => {
    for (const handle of handles.values()) clearTimeout(handle);
    handles.clear();
  };
  signal?.addEventListener("abort", clearAll, { once: true });
  return {
    dispose: () => {
      disposed = true;
      clearAll();
      signal?.removeEventListener("abort", clearAll);
    },
    setTimeout: wrapSyncForVm((callback: () => void, ms: number): number => {
      if (disposed || signal?.aborted) return 0;
      const id = sequence + 1;
      sequence = id;
      const handle = setTimeout(() => {
        handles.delete(id);
        // A throwing timer callback would otherwise reach the host event
        // loop as an unhandled exception; the workflow only ever observes
        // it as a no-op, same as any other host-boundary hook failure.
        try {
          invoke(callback);
        } catch (error) {
          onCallbackError?.(`setTimeout callback threw: ${formatWorkflowError(error)}`);
        }
      }, ms);
      handles.set(id, handle);
      return id;
    }),
    clearTimeout: wrapSyncForVm((id: number): void => {
      const handle = handles.get(id);
      if (!handle) return;
      handles.delete(id);
      clearTimeout(handle);
    }),
    bindVMInvoke(next: (callback: () => void) => void): void {
      invoke = next;
    },
  };
}
