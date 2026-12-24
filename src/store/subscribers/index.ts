import type { Agent } from "@/engine/queue/index.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { registerHookSessionContext } from "@/kernel/hooks/session-context.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { startModelSwitchSubscriber } from "@/store/model-switch/index.ts";
import { startAgentConfigSubscriber } from "@/store/subscribers/agent-config.ts";
import { startAwaitingStatusSubscriber } from "@/store/subscribers/awaiting-status.ts";
import { startBrokerSubscriber } from "@/store/subscribers/broker.ts";
import { startIdleNotificationSubscriber } from "@/store/subscribers/idle-notification.ts";
import {
  startPermissionModeSubscriber,
  startPermissionQueueSubscriber,
} from "@/store/subscribers/permission-queue.ts";
import { startRemoteInvalidationSubscriber } from "@/store/subscribers/remote-invalidation.ts";
import { startRemoteSyncStatusSubscriber } from "@/store/subscribers/remote-sync-status.ts";
import { startSessionBadgesSubscriber } from "@/store/subscribers/session-badges.ts";
import { startTerminalProgressSubscriber } from "@/store/subscribers/terminal-progress.ts";
import { startUsageLimitsSubscriber } from "@/store/subscribers/usage-limits.ts";
import { startWorkflowTasksSubscriber } from "@/store/subscribers/workflow-tasks.ts";

export interface BootCtx {
  readonly agent: Agent;
  readonly broker: Broker;
}

export function bootSubscribers(ctx: BootCtx): () => void {
  const disposers: Array<() => void> = [
    registerHookSessionContext(() => {
      const session = ctx.agent.deps.session;
      return {
        sessionId: session.id,
        cwd: session.cwd,
        transcriptPath: sessionPathForCwd(session.storageCwd, session.id),
      };
    }),
    startAgentConfigSubscriber(ctx.agent),
    startBrokerSubscriber(ctx.broker),
    startUsageLimitsSubscriber(ctx.broker),
    startRemoteSyncStatusSubscriber(),
    startSessionBadgesSubscriber(),
    startAwaitingStatusSubscriber(),
    startPermissionQueueSubscriber(),
    startPermissionModeSubscriber(ctx.broker),
    startWorkflowTasksSubscriber(),
    startRemoteInvalidationSubscriber(),
    startTerminalProgressSubscriber(),
    startIdleNotificationSubscriber(),
    startModelSwitchSubscriber(ctx.broker),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

export { startAgentConfigSubscriber } from "@/store/subscribers/agent-config.ts";
export { startAwaitingStatusSubscriber } from "@/store/subscribers/awaiting-status.ts";
export { readBrokerSlice, startBrokerSubscriber } from "@/store/subscribers/broker.ts";
export {
  readPermissionQueueSlice,
  startPermissionModeSubscriber,
  startPermissionQueueSubscriber,
} from "@/store/subscribers/permission-queue.ts";
export {
  readRemoteInvalidationEpoch,
  startRemoteInvalidationSubscriber,
} from "@/store/subscribers/remote-invalidation.ts";
export { startRemoteSyncStatusSubscriber } from "@/store/subscribers/remote-sync-status.ts";
export { startSessionBadgesSubscriber } from "@/store/subscribers/session-badges.ts";
export { startTerminalProgressSubscriber } from "@/store/subscribers/terminal-progress.ts";
export {
  readUsageLimitSnapshotSlice,
  startUsageLimitsSubscriber,
} from "@/store/subscribers/usage-limits.ts";
export {
  readWorkflowTasksSlice,
  startWorkflowTasksSubscriber,
} from "@/store/subscribers/workflow-tasks.ts";
