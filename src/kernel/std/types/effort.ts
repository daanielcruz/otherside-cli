export const EFFORT_LEVEL_VALUES = ["low", "medium", "high", "xhigh", "max"] as const;

export type EffortLevel = (typeof EFFORT_LEVEL_VALUES)[number];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVEL_VALUES as readonly string[]).includes(value);
}

/** The level a caller named, or nothing when it named none the catalog knows. */
export function asEffortLevel(value: unknown): EffortLevel | undefined {
  return isEffortLevel(value) ? value : undefined;
}

/**
 * Returns `requested` when supported, otherwise clamps down to the highest
 * supported level below it.
 */
export function clampEffortLevel(
  levels: readonly EffortLevel[],
  requested: EffortLevel,
): EffortLevel | null {
  if (levels.includes(requested)) return requested;
  const index = EFFORT_LEVEL_VALUES.indexOf(requested);
  for (let i = index - 1; i >= 0; i--) {
    const candidate = EFFORT_LEVEL_VALUES[i]!;
    if (levels.includes(candidate)) return candidate;
  }
  return null;
}
