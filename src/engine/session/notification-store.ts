import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { EmitItem, EmitItemInput } from "@/engine/queue/priority.ts";
import { sessionsRootForCwd } from "@/engine/session/paths.ts";
import type { Session } from "@/engine/session/record/state.ts";

interface AcceptedNotification {
  kind: "accepted";
  item: EmitItemInput & { notificationId: string };
}

interface DeliveredNotification {
  kind: "delivered";
  notificationId: string;
}

type NotificationEvent = AcceptedNotification | DeliveredNotification;

function notificationPath(session: Pick<Session, "storageCwd" | "id">): string {
  return join(sessionsRootForCwd(session.storageCwd), session.id, "queued-notifications.jsonl");
}

/** Acceptance must reach disk before either the sender or the queue UI can observe it. */
function appendEvent(path: string, event: NotificationEvent): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a", 0o600);
  try {
    writeFileSync(fd, `\n${JSON.stringify(event)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function pendingNotifications(path: string): Map<string, AcceptedNotification["item"]> {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  const pending = new Map<string, AcceptedNotification["item"]>();
  for (const line of content.split("\n")) {
    if (line.length === 0) continue;
    let event: NotificationEvent;
    try {
      event = JSON.parse(line);
    } catch {
      // A torn final append has not been accepted by its sender.
      continue;
    }
    if (event.kind === "accepted" && typeof event.item?.notificationId === "string") {
      pending.set(event.item.notificationId, event.item);
    } else if (event.kind === "delivered") {
      pending.delete(event.notificationId);
    }
  }
  return pending;
}

/** Called only after the delivery attachment is durable; compaction may then remove it. */
export function acknowledgeNotification(
  session: Pick<Session, "storageCwd" | "id">,
  notificationId: string,
): void {
  appendEvent(notificationPath(session), { kind: "delivered", notificationId });
}

/** The active conversation owns main-target notifications independently of user input. */
export function bindNotificationStore(session: Session): () => void {
  // Session identity is mutable during /resume and /clear; this binding is not.
  const identity = { storageCwd: session.storageCwd, id: session.id };
  const path = notificationPath(identity);
  const pending = pendingNotifications(path);
  // The journal owns older entries without an address. Normalize before comparing replayed items.
  for (const item of pending.values()) item.sessionId ??= identity.id;
  for (const record of session.records) {
    if (record.type !== "attachment" || record.attachment.type !== "queued_command") continue;
    const id = record.attachment.notificationId;
    if (typeof id !== "string" || !pending.has(id)) continue;
    acknowledgeNotification(identity, id);
    pending.delete(id);
  }
  const accepted = new Set(pending.keys());
  const persist = (item: EmitItem): void => {
    const id = item.notificationId;
    if (id === undefined) return;
    const { id: _queueId, seq: _arrival, ts: _time, ...input } = item;
    const stored = { ...input, notificationId: id };
    if (JSON.stringify(pending.get(id)) === JSON.stringify(stored)) return;
    appendEvent(path, { kind: "accepted", item: stored });
    pending.set(id, stored);
    accepted.add(id);
  };
  const unbind = emitQueue.registerNotificationPersistence(identity.id, persist);
  for (const item of pending.values()) emitQueue.emit(item);
  return () => {
    unbind();
    emitQueue.cancel(
      (item) => item.notificationId !== undefined && accepted.has(item.notificationId),
      "session-closed",
    );
  };
}
