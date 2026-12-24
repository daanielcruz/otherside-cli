const CONTEXT_WINDOW_SUFFIX = /\[1m\]$/i;

/** A model id without its context-window variant suffix (`claude-opus-5-5[1m]` → `claude-opus-5-5`). */
export function baseModelId(model: string): string {
  return model.replace(CONTEXT_WINDOW_SUFFIX, "");
}
