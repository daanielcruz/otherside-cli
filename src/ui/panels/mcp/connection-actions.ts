import {
  approveProjectMcpServer,
  disableMcpServer,
  enableMcpServer,
  rejectProjectMcpServer,
} from "@/kernel/mcp/config.ts";
import { redactMcpText } from "@/kernel/mcp/display.ts";
import { dropClient } from "@/kernel/mcp/index.ts";
import {
  clearedAuthenticationMessage,
  type McpOutcomeMessage,
} from "@/kernel/mcp/outcome-message.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import {
  clearServerAuthentication,
  type McpMenuOption,
  type McpServerRow,
  resolveInspection,
} from "@/ui/panels/mcp/data.ts";
import {
  changeFailedMessage,
  type McpServerChange,
  reconnectErrorMessage,
  reconnectedMessage,
} from "@/ui/panels/mcp/outcome-messages.ts";
import type { McpServerBusy } from "@/ui/panels/mcp/server-detail.ts";

/**
 * Where the panel lands once an action settles: it closes and reports under `/mcp`,
 * stays on the server with the reason above its menu, or returns to the server list,
 * whose rows already show the change.
 */
export type McpActionOutcome =
  | { readonly kind: "close"; readonly message: McpOutcomeMessage }
  | { readonly kind: "server"; readonly error: string }
  | { readonly kind: "list" };

/** The menu options that change the server's connection, its sign-in, or whether it is used. */
export type McpConnectionActionId = Exclude<
  McpMenuOption["id"],
  "tools" | "authenticate" | "reauthenticate"
>;

export interface McpActionHost {
  start(busy: McpServerBusy): void;
  refreshTools(): Promise<void>;
  settle(outcome: McpActionOutcome): void;
}

interface ConnectionAction {
  readonly busy: McpServerBusy;
  run(): Promise<McpActionOutcome>;
  /** Where a failure is reported, given its already redacted reason. */
  failed(detail: string): McpActionOutcome;
}

/** Server mutations settle once, including failures, without owning navigation or rendering. */
export async function runConnectionAction(
  input: { server: McpServerRow; action: McpConnectionActionId },
  host: McpActionHost,
): Promise<void> {
  const { server } = input;
  const action = connectionAction(server, input.action);
  host.start(action.busy);
  let outcome: McpActionOutcome;
  try {
    outcome = await action.run();
    await host.refreshTools();
  } catch (error: unknown) {
    outcome = action.failed(redactMcpText(errorMessage(error), server.config));
  }
  host.settle(outcome);
}

function connectionAction(server: McpServerRow, id: McpConnectionActionId): ConnectionAction {
  switch (id) {
    case "reconnect":
      return {
        busy: { kind: "reconnect" },
        run: async () => {
          await dropClient(server.name, server.config);
          const inspection = await resolveInspection(
            server.name,
            server.config,
            server.enabled,
            false,
          );
          return {
            kind: "close",
            message: reconnectedMessage({
              serverName: server.name,
              config: server.config,
              inspection,
            }),
          };
        },
        failed: (detail) => ({
          kind: "close",
          message: reconnectErrorMessage(server.name, detail),
        }),
      };
    case "clearAuth":
      return {
        busy: { kind: "update", label: `Clearing authentication for ${server.name}…` },
        run: async () => ({
          kind: "close",
          message: clearedAuthenticationMessage(
            server.name,
            await clearServerAuthentication(server),
          ),
        }),
        failed: (error) => ({ kind: "server", error }),
      };
    case "trust":
    case "trustAll":
      return serverChange(server, "approve", `Approving ${server.name}…`, () =>
        approveProjectMcpServer(process.cwd(), server.name, id === "trustAll"),
      );
    case "reject":
      return serverChange(server, "reject", `Rejecting ${server.name}…`, () =>
        rejectProjectMcpServer(process.cwd(), server.name),
      );
    case "toggle": {
      const label = `${server.enabled ? "Disabling" : "Enabling"} ${server.name}…`;
      const save = server.enabled ? disableMcpServer : enableMcpServer;
      return serverChange(server, server.enabled ? "disable" : "enable", label, async () => {
        await dropClient(server.name, server.config);
        await save(process.cwd(), server.name);
      });
    }
  }
}

/** A saved change returns to the list, where the row shows it; one that failed closes and says why. */
function serverChange(
  server: McpServerRow,
  change: McpServerChange,
  label: string,
  save: () => Promise<void>,
): ConnectionAction {
  return {
    busy: { kind: "update", label },
    run: async () => {
      await save();
      return { kind: "list" };
    },
    failed: (detail) => ({
      kind: "close",
      message: changeFailedMessage(change, server.name, detail),
    }),
  };
}
