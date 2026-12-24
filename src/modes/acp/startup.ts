import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import { settleQueuedWrites } from "@/engine/session/infra.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { registerBuiltinClassifiers } from "@/engine/transport/errors.ts";
import { shutdownAll as closeLanguageServers } from "@/kernel/lsp/client.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import {
  announceProcessRuntime,
  stopAllProcessGroups,
} from "@/kernel/std/proc/process-groups/index.ts";
import {
  installProcessSignalHandlers,
  requestProcessExit,
} from "@/kernel/std/proc/process-shutdown.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { ProtocolConnection } from "@/modes/acp/protocol/connection.ts";
import { AcpServer } from "./server.ts";

export async function runAcpRuntime(): Promise<void> {
  setRuntimeKind("acp");
  process.env.OTHERSIDE_EXECPATH = process.execPath;
  if (process.platform !== "win32") announceProcessRuntime();
  bootstrapLlmApiRegistry();
  registerBuiltinClassifiers();
  registerAllBuiltins();
  const connection = new ProtocolConnection(process.stdout);
  const server = new AcpServer(connection);
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const deadline = setTimeout(() => void requestProcessExit(0), 1500);
      connection.cancelRequests();
      await server.close();
      await connection.drain();
      connection.disconnect();
      await Promise.all([closeAllClients(), stopAllProcessGroups()]);
      closeLanguageServers();
      clearTimeout(deadline);
    })();
    return closing;
  };
  installProcessSignalHandlers(async () => {
    process.stdin.destroy();
    await close();
    await settleQueuedWrites();
  });
  process.stdout.on("error", () => {
    connection.disconnect();
    void requestProcessExit(1);
  });
  try {
    await connection.listen(process.stdin, server);
  } catch (error) {
    if (!closing) throw error;
  } finally {
    await close();
  }
  await requestProcessExit(0);
}
