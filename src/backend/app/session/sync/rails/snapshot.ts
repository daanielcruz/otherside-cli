import type { Device } from "@/backend/shared/device.ts";
import { appPermissionMode } from "@/backend/shared/permission-mode.ts";
import { CATALOG } from "@/commands/catalog.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import {
  type CredentialsBundle,
  hasConfiguredProviderCredential,
} from "@/kernel/storage/credentials.ts";
import {
  catalogModels,
  catalogProviderConfig,
  findCatalogModel,
} from "@/kernel/storage/model-catalog.ts";

function providerIsConfiguredForCatalog(
  credentials: CredentialsBundle,
  providerId: string,
): boolean {
  return isProviderId(providerId) && hasConfiguredProviderCredential(credentials, providerId);
}

export function compileAvailableModels(credentials: CredentialsBundle): Array<{
  id: string;
  name: string;
  models: Array<{ id: string; name: string }>;
}> {
  const catalog = catalogModels();
  const providers = new Map<
    string,
    { id: string; name: string; models: Array<{ id: string; name: string }> }
  >();
  for (const m of catalog) {
    if (!providerIsConfiguredForCatalog(credentials, m.provider)) continue;
    const config = catalogProviderConfig(m.provider);
    const gate = config?.modelAvailable ?? (() => true);
    if (!gate(m.id, null)) continue;
    let providerSnapshot = providers.get(m.provider);
    if (!providerSnapshot) {
      providerSnapshot = {
        id: m.provider,
        name: config?.provider?.label ?? m.provider,
        models: [],
      };
      providers.set(m.provider, providerSnapshot);
    }
    providerSnapshot.models.push({ id: m.id, name: m.displayName });
  }
  return Array.from(providers.values());
}

export type AvailableModelsProviders = ReturnType<typeof compileAvailableModels>;

export interface PanelCommand {
  name: string;
  aliases?: string[];
  opens: "always" | "bare";
  subcommands?: string[];
}

/** The commands that open a panel only the terminal can show, so the app can decide before sending one. */
export function compilePanelCommands(): PanelCommand[] {
  return CATALOG.flatMap((command) => {
    if (!command.panel) return [];
    return [
      {
        name: command.name,
        ...(command.aliases ? { aliases: [...command.aliases] } : {}),
        opens: command.panel,
        ...(command.panelSubcommands ? { subcommands: [...command.panelSubcommands] } : {}),
      },
    ];
  });
}

export function sessionLivePayload(args: {
  device: Device;
  session: Session;
  sessionId?: string;
  broker: Broker;
  sessionSyncStatus: string;
}): {
  id: string;
  environment_id: string;
  provider: string;
  model: string;
  permission_mode: string;
  status: string;
  project: string;
  branch: string | null;
  updated_at: string;
} {
  const { device, session, broker, sessionSyncStatus } = args;
  const sessionId = args.sessionId ?? session.id;
  const brokerState = broker.read();
  const modelEntry = findCatalogModel({ provider: brokerState.provider, model: brokerState.model });
  return {
    id: sessionId,
    environment_id: device.id,
    provider: brokerState.provider,
    model: modelEntry?.displayName ?? brokerState.model,
    permission_mode: appPermissionMode(brokerState.permissionMode),
    status: sessionSyncStatus,
    project: session.cwd,
    branch: session.gitBranch || null,
    updated_at: new Date().toISOString(),
  };
}
