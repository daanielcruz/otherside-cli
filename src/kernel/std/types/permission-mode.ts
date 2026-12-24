/** In order of escalation: every list of modes and the Shift+Tab cycle follow it. */
export const PERMISSION_MODES = ["default", "accept-edits", "yolo"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface PermissionModeDisplay {
  /** The mode's name wherever a person or a client reads it. */
  name: string;
  /** The name as it reads inside a sentence. */
  phrase: string;
  description: string;
}

export const PERMISSION_MODE_DISPLAY: Readonly<Record<PermissionMode, PermissionModeDisplay>> = {
  default: {
    name: "Supervised",
    phrase: "supervised mode",
    description: "Asks before edits and before commands that are not read-only.",
  },
  "accept-edits": {
    name: "Auto-accept edits",
    phrase: "auto-accept edits",
    description: "Edits project files and runs file commands there; asks before other commands.",
  },
  yolo: {
    name: "Yolo",
    phrase: "yolo mode",
    description: "Runs everything without asking, except ask rules and risky deletes.",
  },
};

export function permissionModeName(mode: PermissionMode): string {
  return PERMISSION_MODE_DISPLAY[mode].name;
}

// Settings, saved sessions, agent definitions and paired devices can still name
// a mode the product no longer offers; each reads as the mode closest to it.
const RETIRED_MODES: Readonly<Record<string, PermissionMode>> = { plan: "default" };

/** Every stored or typed permission mode passes through here; anything unknown is undefined. */
export function parsePermissionMode(value: unknown): PermissionMode | undefined {
  if (typeof value !== "string") return undefined;
  const known = PERMISSION_MODES.find((mode) => mode === value);
  return known ?? RETIRED_MODES[value];
}

// The value a permission mode goes out as on the headless surface and in hook input.
// A full-set Record keeps this exhaustive: a new PermissionMode breaks tsc here.
const PERMISSION_MODE_WIRE: Record<PermissionMode, string> = {
  default: "default",
  "accept-edits": "acceptEdits",
  yolo: "bypassPermissions",
};

export function permissionModeToWire(mode: PermissionMode): string {
  return PERMISSION_MODE_WIRE[mode];
}
