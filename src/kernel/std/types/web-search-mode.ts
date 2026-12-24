export const WEB_SEARCH_MODES = ["standard", "extended"] as const;
export type WebSearchMode = (typeof WEB_SEARCH_MODES)[number];

export function isWebSearchMode(value: unknown): value is WebSearchMode {
  return WEB_SEARCH_MODES.some((mode) => mode === value);
}
