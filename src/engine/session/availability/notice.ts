import type {
  AvailabilityNotice,
  ConnectingServer,
  FailedServer,
  ServerInstruction,
  ServerInstructionChange,
  ToolNameChange,
} from "@/kernel/std/types/availability-notice.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { CurrentAvailability } from "./types.ts";

/** One group of tools as the conversation was told of it. */
interface ToolLedger {
  /** Announced and not announced gone since. */
  readonly live: Set<string>;
  /** Announced at any point the conversation still holds. */
  readonly ever: Set<string>;
}

/** What the notices a conversation holds told it, folded in order. */
export interface AnnouncedAvailability {
  readonly builtinTools: ToolLedger;
  readonly serverTools: ToolLedger;
  connectingServers: readonly ConnectingServer[];
  failedServers: readonly FailedServer[];
  readonly instructions: Map<string, string>;
}

/**
 * Folds every notice the messages carry. Messages are the only source: a
 * compaction, rewind or clear that drops a notice drops what it told, and the
 * next change announces it again.
 */
export function announcedAvailability(messages: readonly Message[]): AnnouncedAvailability {
  const announced: AnnouncedAvailability = {
    builtinTools: { live: new Set(), ever: new Set() },
    serverTools: { live: new Set(), ever: new Set() },
    connectingServers: [],
    failedServers: [],
    instructions: new Map(),
  };
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "text" && block.availabilityNotice !== undefined) {
        foldNotice(announced, block.availabilityNotice);
      }
    }
  }
  return announced;
}

function foldNotice(announced: AnnouncedAvailability, notice: AvailabilityNotice): void {
  if (notice.builtinTools) foldToolChange(announced.builtinTools, notice.builtinTools);
  if (notice.serverTools) foldToolChange(announced.serverTools, notice.serverTools);
  if (notice.connectingServers) announced.connectingServers = notice.connectingServers;
  if (notice.failedServers) announced.failedServers = notice.failedServers;
  if (notice.instructions) {
    for (const server of notice.instructions.removed) announced.instructions.delete(server);
    for (const entry of notice.instructions.added) {
      announced.instructions.set(entry.server, entry.text);
    }
  }
}

function foldToolChange(ledger: ToolLedger, change: ToolNameChange): void {
  for (const name of [...change.added, ...change.restored]) {
    ledger.live.add(name);
    ledger.ever.add(name);
  }
  for (const name of change.removed) ledger.live.delete(name);
}

/** What the conversation was not told yet, or null when it knows everything current. */
export function availabilityChange(
  announced: AnnouncedAvailability,
  current: CurrentAvailability,
): AvailabilityNotice | null {
  const tools = current.tools;
  const builtinTools = tools ? toolChange(announced.builtinTools, tools.builtin) : null;
  const serverTools = tools ? toolChange(announced.serverTools, tools.server) : null;
  const connectingServers = connectingChange(
    announced.connectingServers,
    current.servers?.connecting,
  );
  const failedServers = failedChange(announced.failedServers, current.servers?.failed);
  const instructions = instructionChange(announced.instructions, current.instructions);
  const notice: AvailabilityNotice = {
    ...(builtinTools !== null ? { builtinTools } : {}),
    ...(serverTools !== null ? { serverTools } : {}),
    ...(connectingServers !== null ? { connectingServers } : {}),
    ...(failedServers !== null ? { failedServers } : {}),
    ...(instructions !== null ? { instructions } : {}),
  };
  return Object.keys(notice).length > 0 ? notice : null;
}

function toolChange(ledger: ToolLedger, current: readonly string[]): ToolNameChange | null {
  const now = new Set(current);
  const absent = current.filter((name) => !ledger.live.has(name));
  const added = absent.filter((name) => !ledger.ever.has(name));
  const restored = absent.filter((name) => ledger.ever.has(name));
  const removed = [...ledger.live].filter((name) => !now.has(name));
  if (added.length + restored.length + removed.length === 0) return null;
  return { added, restored, removed };
}

/** The current list, when a server joined or left it or began connecting anew. */
function connectingChange(
  announced: readonly ConnectingServer[],
  current: readonly ConnectingServer[] | undefined,
): readonly ConnectingServer[] | null {
  if (current === undefined) return null;
  const same =
    announced.length === current.length &&
    announced.every(
      (server, i) => server.name === current[i]?.name && server.spell === current[i]?.spell,
    );
  return same ? null : current;
}

/** A server reads as changed when its name, code or error text does. */
function failedChange(
  announced: readonly FailedServer[],
  current: readonly FailedServer[] | undefined,
): readonly FailedServer[] | null {
  if (current === undefined) return null;
  const same =
    announced.length === current.length &&
    announced.every(
      (server, i) =>
        server.name === current[i]?.name &&
        server.code === current[i]?.code &&
        server.error === current[i]?.error,
    );
  return same ? null : current;
}

function instructionChange(
  announced: ReadonlyMap<string, string>,
  current: readonly ServerInstruction[] | undefined,
): ServerInstructionChange | null {
  if (current === undefined) return null;
  const now = new Set(current.map((entry) => entry.server));
  const added = current.filter((entry) => announced.get(entry.server) !== entry.text);
  const removed = [...announced.keys()].filter((server) => !now.has(server)).sort();
  if (added.length + removed.length === 0) return null;
  return { added, removed };
}
