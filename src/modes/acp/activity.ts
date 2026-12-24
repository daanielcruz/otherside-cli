import { sessionActivity } from "@/engine/background/activity.ts";
import {
  subscribeCompletion,
  subscribe as subscribeTasks,
} from "@/engine/background/tasks/background.ts";
import {
  subscribeWorkflowCompletion,
  subscribeWorkflowTasks,
  subscribeWorkflowUsage,
} from "@/engine/background/workflows/runtime/store/store.ts";
import { stampedWorktreeStateFrom } from "@/engine/session/worktree.ts";
import { currentWait, subscribeWaits, type TurnWait } from "@/engine/transport/waiting.ts";
import { getTrackedCwd, subscribeTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { CoalescedUpdate } from "./protocol/coalesced-update.ts";
import type { ProtocolClient, ProtocolObject } from "./protocol/types.ts";
import type { OpenSession, SessionInventory } from "./session/index.ts";

interface ObservedSession {
  opened: OpenSession;
  directory: string;
  snapshot?: string;
}

/** What the session's running turn waits on, as the `otherside/turnWaiting` capability names it. */
function waitingUpdate(wait: TurnWait): ProtocolObject {
  return {
    phase: wait.phase,
    since: wait.since,
    provider: wait.provider,
    model: wait.model,
    ...(wait.received ? { received: { ...wait.received } } : {}),
    ...(wait.retry ? { retry: { ...wait.retry } } : {}),
    message: wait.message,
    messageAt: wait.at,
  };
}

export class SessionActivity {
  private readonly observed = new Map<string, ObservedSession>();
  private readonly updates = new CoalescedUpdate(() => this.publishSnapshots());
  private readonly subscriptions: Array<() => void>;
  private cwdOwner: OpenSession | undefined;
  private closed = false;
  private publication = Promise.resolve();

  constructor(
    private readonly inventory: SessionInventory,
    private readonly client: ProtocolClient,
  ) {
    const changed = (): void => this.updates.schedule();
    this.subscriptions = [
      subscribeTasks(changed),
      subscribeCompletion(changed),
      subscribeWorkflowTasks(changed),
      subscribeWorkflowCompletion(changed),
      subscribeWorkflowUsage(changed),
      subscribeWaits(changed),
      subscribeTrackedCwd(() => {
        const opened = this.cwdOwner;
        if (!opened || !this.inventory.has(opened)) return;
        this.publishDirectory(opened);
        changed();
      }),
    ];
  }

  watch(opened: OpenSession): void {
    if (this.closed) return;
    const sessionId = opened.session.id;
    if (!this.observed.has(sessionId))
      this.observed.set(sessionId, { opened, directory: JSON.stringify(this.directory(opened)) });
    this.updates.schedule();
  }

  activate(opened: OpenSession): void {
    this.cwdOwner = opened;
  }

  unwatch(sessionId: string): void {
    this.observed.delete(sessionId);
    if (this.cwdOwner?.session.id === sessionId) this.cwdOwner = undefined;
  }

  snapshot(opened: OpenSession): ProtocolObject {
    const waiting = currentWait(opened.session.id);
    return {
      ...this.directory(opened),
      ...sessionActivity(opened.session.id),
      ...(waiting ? { waiting: waitingUpdate(waiting) } : {}),
    };
  }

  private directory(opened: OpenSession): ProtocolObject {
    const { session } = opened;
    const stamped = stampedWorktreeStateFrom(session.records);
    const recorded = stamped.stamped ? stamped.state : null;
    const worktree = session.worktree ?? (recorded?.activePath === session.cwd ? recorded : null);
    return {
      sessionId: session.id,
      cwd: this.cwdOwner === opened ? getTrackedCwd() : session.cwd,
      ...(worktree
        ? {
            worktree: {
              path: worktree.activePath,
              ...(worktree.managedBranch !== undefined ? { branch: worktree.managedBranch } : {}),
              ...(worktree.baseSha !== undefined ? { baseSha: worktree.baseSha } : {}),
            },
          }
        : {}),
    };
  }

  private publishDirectory(opened: OpenSession): void {
    const observed = this.observed.get(opened.session.id);
    if (!observed) return;
    const directory = this.directory(opened);
    const serialized = JSON.stringify(directory);
    if (observed.directory === serialized) return;
    observed.directory = serialized;
    this.enqueue(observed, "_otherside/session_cwd_changed", directory);
  }

  private publishSnapshots(): void {
    for (const observed of this.observed.values()) {
      const snapshot = this.snapshot(observed.opened);
      const serialized = JSON.stringify(snapshot);
      if (observed.snapshot === serialized) continue;
      observed.snapshot = serialized;
      this.enqueue(observed, "_otherside/session_activity_changed", snapshot);
    }
  }

  private enqueue(observed: ObservedSession, method: string, params: ProtocolObject): void {
    this.publication = this.publication
      .then(async () => {
        if (
          this.closed ||
          this.observed.get(observed.opened.session.id) !== observed ||
          !this.inventory.has(observed.opened)
        )
          return;
        await this.client.notify(method, params);
      })
      .catch((error: unknown) => {
        process.stderr.write(
          `ACP activity: ${error instanceof Error ? error.message : "Publication failed"}\n`,
        );
      });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.updates.close();
    for (const stop of this.subscriptions) stop();
    this.observed.clear();
    this.cwdOwner = undefined;
    await this.publication;
  }
}
