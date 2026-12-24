import type { z } from "zod";
import {
  ExtensionConnection,
  ExtInvalidInput,
  ExtRefusal,
  ExtStoreFailure,
} from "@/engine/extensions/index.ts";
import type { McpAddCommand } from "@/kernel/mcp/server-flags.ts";
import { parseArgs } from "@/modes/args.ts";
import { CoalescedUpdate } from "./protocol/coalesced-update.ts";
import { invalidParams, ProtocolError, parseParams } from "./protocol/errors.ts";
import {
  extActionParams,
  extAreasParams,
  extDetailParams,
  extListParams,
  extOperationParams,
  extOperationSubmitParams,
  extOperationsParams,
} from "./protocol/schema.ts";
import type { ProtocolClient, ProtocolReply } from "./protocol/types.ts";

function extensionInput<T>(schema: z.ZodType<T>, params: unknown): T {
  try {
    return parseParams(schema, params);
  } catch {
    return invalidParams("Invalid extension parameters.");
  }
}

/** An engine refusal keeps its sentence and reason; anything unexpected says only that it failed. */
async function answer<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ExtRefusal) throw new ProtocolError(error.code, error.message, error.data);
    if (error instanceof ExtInvalidInput) invalidParams(error.message);
    if (error instanceof ExtStoreFailure) throw new ProtocolError(-32603, error.message);
    throw new ProtocolError(-32603, "The request could not be completed.");
  }
}

/** A pasted `mcp add` command, read by the command line's own parser. */
function parseMcpCommand(words: string[]): McpAddCommand {
  const mode = parseArgs(["otherside", "otherside", ...words]);
  if (mode.kind === "mcp") return mode.command;
  throw new Error(mode.kind === "error" ? mode.message : "Paste a command that adds a server.");
}

/** One `ext_changed` key: the area and the directory, absent for every directory. */
function changeKey(area: string, directory: string | undefined): string {
  return JSON.stringify([area, directory ?? null]);
}

/** The extension family over ACP: parses each request, calls the engine, maps its refusals. */
export class AcpExtensions {
  private readonly connection: ExtensionConnection;
  private stopping = false;
  private readonly pendingChanges = new Set<string>();
  private readonly changes = new CoalescedUpdate(() => this.sendChanges());

  constructor(private readonly client: ProtocolClient) {
    this.connection = new ExtensionConnection({
      operationChanged: (operation) => this.send("_otherside/ext_operation_changed", { operation }),
      areaChanged: (area, directory) => {
        this.pendingChanges.add(changeKey(area, directory));
        this.changes.schedule();
      },
      parseMcpCommand,
    });
  }

  private send(method: string, params: Record<string, unknown>): void {
    if (this.stopping) return;
    void this.client.notify(method, params).catch(() => {});
  }

  private sendChanges(): void {
    const keys = [...this.pendingChanges];
    this.pendingChanges.clear();
    for (const key of keys) {
      const [area, directory] = JSON.parse(key) as [string, string | null];
      this.send("_otherside/ext_changed", { area, ...(directory !== null ? { directory } : {}) });
    }
  }

  async request(method: string, params: unknown): Promise<ProtocolReply | null> {
    switch (method) {
      case "_otherside/ext_areas":
        extensionInput(extAreasParams, params ?? {});
        return { result: this.connection.areas() };
      case "_otherside/ext_list": {
        const { query: _query, ...request } = extensionInput(extListParams, params);
        return { result: await answer(() => this.connection.list(request)) };
      }
      case "_otherside/ext_detail": {
        const request = extensionInput(extDetailParams, params);
        return { result: await answer(() => this.connection.detail(request)) };
      }
      case "_otherside/ext_action": {
        const request = extensionInput(extActionParams, params);
        const { reply, afterReply } = await answer(() => this.connection.action(request));
        return { result: reply, ...(afterReply ? { afterResponse: afterReply } : {}) };
      }
      case "_otherside/ext_operations":
        extensionInput(extOperationsParams, params ?? {});
        return { result: this.connection.listOperations() };
      case "_otherside/ext_operation_cancel": {
        const { operationId } = extensionInput(extOperationParams, params);
        return { result: await answer(() => this.connection.cancelOperation(operationId)) };
      }
      case "_otherside/ext_operation_submit": {
        const { operationId, input } = extensionInput(extOperationSubmitParams, params);
        return { result: await answer(() => this.connection.submitOperation(operationId, input)) };
      }
      default:
        return null;
    }
  }

  async close(): Promise<void> {
    this.stopping = true;
    this.changes.close();
    await this.connection.close();
  }
}
