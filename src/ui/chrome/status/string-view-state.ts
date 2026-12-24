import { normalizeDefaultMode, updateConfig } from "@/kernel/config/config.ts";
import { readPolicyRaw } from "@/kernel/config/resolver.ts";
import type { PermissionMode } from "@/kernel/std/types/request.ts";
import {
  type BrokerState,
  getProcessBroker,
  nextPermissionMode,
} from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { applyBrokerEvent, readBrokerSlice } from "@/store/subscribers/broker.ts";

export const STRING_VIEW_DEMO_BROKER_STATE: BrokerState = {
  provider: "codex",
  model: "gpt-6.1-terra",
  effort: "high",
  fastMode: true,
  permissionMode: "yolo",
  multiProvider: false,
};

/**
 * The route the chrome states. The live broker is the truth and answers first, so a
 * frame painted between a route change and its mirror write still names the new route;
 * the mirror answers where no process broker exists, and the stand-in route only ever
 * answers a store that carries nothing at all.
 */
export function readStringViewBrokerState(): BrokerState {
  return (
    getProcessBroker()?.read() ??
    readBrokerSlice(appStore.getState().engine) ??
    STRING_VIEW_DEMO_BROKER_STATE
  );
}

/**
 * The shift+tab step, wherever it is pressed: the session's permission mode advances
 * one place in the cycle and becomes the mode new sessions start in. One writer so the
 * chat and the confirmation surface move the same mode the same way. Answers the mode
 * the session now runs in.
 */
export function cycleStringViewPermissionMode(): PermissionMode {
  const mode = nextPermissionMode(readStringViewBrokerState().permissionMode);
  applyBrokerEvent({ kind: "cycle_permission_mode" }, { permissionMode: mode });
  saveDefaultPermissionMode(mode);
  return mode;
}

/**
 * A mode the user picks is saved as `defaultMode`, the way a picked model is, unless
 * managed policy sets the default. The write waits for the frame that shows the new
 * mode, so the key that picked it never waits on the settings file.
 */
export function saveDefaultPermissionMode(mode: PermissionMode): void {
  setTimeout(() => {
    if (policySetsDefaultMode()) return;
    void updateConfig((config) => {
      config.defaultMode = mode;
    }).catch(() => {});
  }, 0);
}

function policySetsDefaultMode(): boolean {
  try {
    return normalizeDefaultMode(readPolicyRaw().defaultMode) !== undefined;
  } catch {
    // A policy that cannot be read may be the one that sets it.
    return true;
  }
}

export function seedStringViewBrokerState(): void {
  if (readBrokerSlice(appStore.getState().engine) !== undefined) return;
  if (getProcessBroker() !== undefined) return;
  dispatch({ type: "engine/setSlice", key: "broker", value: STRING_VIEW_DEMO_BROKER_STATE });
}
