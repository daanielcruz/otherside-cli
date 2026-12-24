import type { PendingChange } from "@/commands/index.ts";
import { appendRecord, nowIso, type Session, type SessionRecord } from "@/engine/session/index.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { type UserConfig, updateConfig } from "@/kernel/config/config.ts";
import { formatImageRef, imageRefMatches } from "@/kernel/std/paste/ref.ts";
import { isImageMediaType } from "@/kernel/std/types/attachment.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import {
  getQueueMessages,
  type QueuedMessage,
  type QueuedPastedImage,
  queueActions,
} from "@/store/index.ts";
import { authorizeModelSwitch, modelSwitchContext } from "@/store/model-switch/index.ts";
import { createPasteStore } from "@/store/paste-store/index.ts";
import { expandToContentBlocks } from "@/ui/input/paste/references.ts";

export interface QueueHelpersDeps {
  pasteStoreRef: { current: ReturnType<typeof createPasteStore> };
  session: Session;
  broker: Broker;
  compactTerminalRef: { current: boolean };
  /** The config in force — a directory move replaces it. */
  currentConfig: () => UserConfig;
}

export interface QueueHelpers {
  /** Queues typed text as the prompt would send it; the entry it became. */
  pushQueued: (text: string) => QueuedMessage;
  popAllQueued: () => string | null;
  restoreQueuedEntry: (entry: QueuedMessage) => string;
  /** Empties the queue, recording the withdrawal of every entry in the session. */
  withdrawAllQueued: () => readonly QueuedMessage[];
  applyPendingChange: (change: PendingChange) => void | Promise<string | undefined>;
}

const IMAGE_REF = /\[Image #(\d+)\]/g;

/** The record of a queued entry that left the queue without reaching the model. */
export function queuedEntryWithdrawal(entry: QueuedMessage): SessionRecord {
  return { type: "injection_dequeued", ts: nowIso(), text: entry.expanded, queueId: entry.id };
}

export function createQueueHelpers(deps: QueueHelpersDeps): QueueHelpers {
  const { pasteStoreRef, session, broker, compactTerminalRef, currentConfig } = deps;

  const pushQueued = (text: string): QueuedMessage => {
    const expansion = expandToContentBlocks(text, pasteStoreRef.current, session.id);
    const expanded = expansion.text.length > 0 ? expansion.text : text;
    const pastedImages: QueuedPastedImage[] = [];
    const seen = new Set<number>();
    for (const refMatch of text.matchAll(IMAGE_REF)) {
      const id = Number(refMatch[1]);
      if (seen.has(id)) continue;
      seen.add(id);
      const stored = pasteStoreRef.current.get(id);
      if (stored && stored.type === "image" && stored.mediaType) {
        pastedImages.push({
          id,
          data: stored.content,
          mediaType: stored.mediaType,
          ...(stored.sourcePath ? { localPath: stored.sourcePath } : {}),
        });
      }
    }
    const msg: QueuedMessage = {
      id: `q_${Date.now()}_${getQueueMessages().length}`,
      text,
      expanded,
      blocks: expansion.blocks,
      ...(pastedImages.length > 0 ? { pastedImages } : {}),
    };
    queueActions.push(msg);
    session.append("queued_input", { text: expanded });
    void appendRecord(session, {
      type: "injection_queued",
      ts: nowIso(),
      text: expanded,
      source: "user",
      queueId: msg.id,
      originalText: msg.text,
    }).catch(() => {});
    return msg;
  };

  const withdrawAllQueued = (): readonly QueuedMessage[] => {
    const current = getQueueMessages();
    queueActions.clear();
    for (const msg of current) {
      void appendRecord(session, queuedEntryWithdrawal(msg)).catch(() => {});
      msg.spoken?.onWithdrawn();
    }
    return current;
  };

  const restoreQueuedEntry = (entry: QueuedMessage): string =>
    withImagesRestored(entry, pasteStoreRef.current);

  const popAllQueued = (): string | null => {
    const withdrawn = withdrawAllQueued();
    const typed = withdrawn.filter((entry) => entry.spoken === undefined);
    if (typed.length === 0) return null;
    return typed.map(restoreQueuedEntry).join("\n");
  };

  let routeRequest = 0;
  const applyPendingChange = (change: PendingChange): void | Promise<string | undefined> => {
    if (change.kind === "set_model") {
      const before = broker.read();
      if (before.model !== change.model || before.provider !== change.provider) {
        const ticket = ++routeRequest;
        const verdict = authorizeModelSwitch(
          modelSwitchContext(before, change, "command", change.requestedModel ?? change.model),
        );
        if (verdict)
          return verdict.then((reason) => {
            if (reason) return reason;
            if (ticket !== routeRequest || broker.read() !== before)
              return "Model switch superseded";
            commitPendingChange(change);
            return undefined;
          });
      }
    }
    commitPendingChange(change);
  };

  const commitPendingChange = (change: PendingChange): void => {
    if (change.kind === "set_model") {
      compactTerminalRef.current = false;
      broker.dispatch({
        kind: "set_route",
        route: { provider: change.provider, model: change.model },
        source: "command",
        requestedModel: change.requestedModel ?? change.model,
        ...(change.fastMode !== undefined ? { fastMode: change.fastMode } : {}),
      });
      if (change.persistDefault) {
        const provider = change.provider;
        const model = change.model;
        void updateConfig((cfg) => {
          cfg.defaultProvider = provider;
          cfg.defaultModel = model;
        });
      }
    } else if (change.kind === "set_effort") {
      broker.dispatch({ kind: "set_effort", effort: change.effort });
    } else if (change.kind === "set_ultracode") {
      broker.dispatch({
        kind: "set_ultracode",
        enabled: change.enabled,
        effort: currentConfig().ultracodeEffort ?? "high",
      });
    } else if (change.kind === "set_fast_mode") {
      broker.dispatch({ kind: "set_fast_mode", enabled: change.enabled });
      const provider = broker.read().provider;
      void updateConfig((cfg) => {
        cfg.fastModeByProvider = {
          ...(cfg.fastModeByProvider ?? {}),
          [provider]: change.enabled,
        };
      });
    }
    // The boot meta snapshot is flushed with the first record; a change applied
    // before that flush must be reflected in it or the stale boot state wins.
    if (session.pendingMeta !== null && change.kind !== "set_goal") {
      session.pendingMeta = sessionMetaFromBrokerState(session, broker.read(), nowIso());
    }
  };

  return {
    pushQueued,
    popAllQueued,
    restoreQueuedEntry,
    withdrawAllQueued,
    applyPendingChange,
  };
}

/**
 * A queued entry's text as the prompt can edit it again: each image it carries is
 * back in the paste store its placeholder names. A store replaced since the entry
 * queued (a `/clear` keeps the queue but starts a fresh store) gets the image anew,
 * and the placeholder follows it to its new number.
 */
function withImagesRestored(entry: QueuedMessage, pasteStore: PasteStore): string {
  const renumbered = new Map<number, string>();
  for (const image of entry.pastedImages ?? []) {
    const stored = pasteStore.get(image.id);
    if (stored?.type === "image" && stored.content === image.data) continue;
    if (!isImageMediaType(image.mediaType)) continue;
    const { placeholder } = pasteStore.add({
      type: "image",
      content: image.data,
      mediaType: image.mediaType,
      ...(image.localPath ? { sourcePath: image.localPath } : {}),
    });
    renumbered.set(image.id, placeholder);
  }
  const referenced = new Set(imageRefMatches(entry.expanded).map((ref) => ref.id));
  const missing = (entry.pastedImages ?? [])
    .filter((image) => !referenced.has(image.id))
    .map((image) => renumbered.get(image.id) ?? formatImageRef(image.id));
  const text = entry.expanded.replace(
    IMAGE_REF,
    (match, id: string) => renumbered.get(Number(id)) ?? match,
  );
  return [...missing, text].join(" ");
}
