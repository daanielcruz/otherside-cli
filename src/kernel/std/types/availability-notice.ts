import { isRecord } from "@/kernel/std/value-guards.ts";

/**
 * How one group of loadable tools changed since the conversation last heard of
 * it: tools new to it, tools it heard of earlier that came back, tools it can no
 * longer load.
 */
export interface ToolNameChange {
  readonly added: readonly string[];
  readonly restored: readonly string[];
  readonly removed: readonly string[];
}

/** A server that could not be reached, with what its connection reported. */
export interface FailedServer {
  readonly name: string;
  readonly code?: string;
  readonly error?: string;
}

/**
 * A server still connecting. `spell` tells one stretch of connecting from the
 * next, so a server that connected and then began again reads as news.
 */
export interface ConnectingServer {
  readonly name: string;
  readonly spell?: number;
}

/** What one server asks of the model. */
export interface ServerInstruction {
  readonly server: string;
  readonly text: string;
}

export interface ServerInstructionChange {
  readonly added: readonly ServerInstruction[];
  readonly removed: readonly string[];
}

/**
 * What changed in what a conversation can load or must know about its servers,
 * since the notices it already holds. A field that is absent did not change; a
 * server list that is present is the whole current list, so an empty one says
 * the earlier list no longer stands.
 */
export interface AvailabilityNotice {
  /** Bundled tools ToolSearch loads. */
  readonly builtinTools?: ToolNameChange;
  /** Tools a connected server offers. */
  readonly serverTools?: ToolNameChange;
  readonly connectingServers?: readonly ConnectingServer[];
  readonly failedServers?: readonly FailedServer[];
  readonly instructions?: ServerInstructionChange;
}

/** Marks a conversation block that opens an availability notice. */
export const AVAILABILITY_NOTICE_REMINDER = "availability_notice";

/** Marks a block that goes on with the notice the block before it opened. */
export const AVAILABILITY_NOTICE_CONTINUED = "availability_notice_continued";

function stringList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((item) => typeof item === "string") ? value : null;
}

function readToolNameChange(value: unknown): ToolNameChange | null {
  if (!isRecord(value)) return null;
  const added = stringList(value.added);
  const restored = stringList(value.restored);
  const removed = stringList(value.removed);
  if (added === null || restored === null || removed === null) return null;
  return { added, restored, removed };
}

/** A failed server as stored: a bare name in older notices, a described one now. */
function readFailedServer(value: unknown): FailedServer | null {
  if (typeof value === "string") return { name: value };
  if (!isRecord(value) || typeof value.name !== "string") return null;
  return {
    name: value.name,
    ...(typeof value.code === "string" ? { code: value.code } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
}

function readFailedServers(value: unknown): readonly FailedServer[] | null {
  if (!Array.isArray(value)) return null;
  const servers = value.map(readFailedServer);
  const read = servers.filter((server): server is FailedServer => server !== null);
  return read.length === servers.length ? read : null;
}

/** A connecting server as stored: a bare name in older notices, with its spell now. */
function readConnectingServer(value: unknown): ConnectingServer | null {
  if (typeof value === "string") return { name: value };
  if (!isRecord(value) || typeof value.name !== "string") return null;
  return { name: value.name, ...(typeof value.spell === "number" ? { spell: value.spell } : {}) };
}

function readConnectingServers(value: unknown): readonly ConnectingServer[] | null {
  if (!Array.isArray(value)) return null;
  const servers = value.map(readConnectingServer);
  const read = servers.filter((server): server is ConnectingServer => server !== null);
  return read.length === servers.length ? read : null;
}

function readServerInstruction(value: unknown): ServerInstruction | null {
  if (!isRecord(value) || typeof value.server !== "string" || typeof value.text !== "string") {
    return null;
  }
  return { server: value.server, text: value.text };
}

function readInstructionChange(value: unknown): ServerInstructionChange | null {
  if (!isRecord(value) || !Array.isArray(value.added)) return null;
  const added = value.added.map(readServerInstruction);
  const removed = stringList(value.removed);
  if (removed === null || added.some((entry) => entry === null)) return null;
  return { added: added.filter((entry): entry is ServerInstruction => entry !== null), removed };
}

/**
 * Reads a stored notice. A field that does not hold its shape, or that this
 * version no longer announces, is dropped rather than failing the notice, so
 * what remains still counts as announced.
 */
export function readAvailabilityNotice(value: unknown): AvailabilityNotice | null {
  if (!isRecord(value)) return null;
  const builtinTools = readToolNameChange(value.builtinTools);
  const serverTools = readToolNameChange(value.serverTools);
  const connectingServers = readConnectingServers(value.connectingServers);
  const failedServers = readFailedServers(value.failedServers);
  const instructions = readInstructionChange(value.instructions);
  return {
    ...(builtinTools !== null ? { builtinTools } : {}),
    ...(serverTools !== null ? { serverTools } : {}),
    ...(connectingServers !== null ? { connectingServers } : {}),
    ...(failedServers !== null ? { failedServers } : {}),
    ...(instructions !== null ? { instructions } : {}),
  };
}

/** The part of a notice about servers' instructions, apart from the rest. */
export function instructionPart(notice: AvailabilityNotice): AvailabilityNotice | null {
  return notice.instructions !== undefined ? { instructions: notice.instructions } : null;
}

/** The part of a notice about tools and server connections, apart from instructions. */
export function availabilityPart(notice: AvailabilityNotice): AvailabilityNotice | null {
  const { instructions: _instructions, ...rest } = notice;
  return Object.keys(rest).length > 0 ? rest : null;
}
