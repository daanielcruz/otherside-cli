import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";
import { syncDirectory } from "@/kernel/std/fs/secure-fs.ts";
import { EFFORT_LEVEL_VALUES } from "@/kernel/std/types/effort.ts";
import { PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";
import { WORKFLOW_FAILURE_CATEGORIES, type WorkflowFailureCategory } from "../failures.ts";
import { type LegacyAgentInput, readLegacyAgentInput } from "../subagent/legacy-import.ts";
import type { WorkflowDecisionEntry } from "../task-decisions.ts";

export interface WorkflowOutputRecord {
  type: "result";
  key: string;
  agentId: string;
  result: unknown;
}
export interface WorkflowDispatchRecord {
  type: "started";
  key: string;
  agentId: string;
}
export interface WorkflowRunMetadataRecord {
  type: "meta";
  args?: unknown;
  scriptPath?: string;
}
export const WORKFLOW_EVENT_KINDS = [
  "manifest",
  "attempt_started",
  "attempt_resumed",
  "attempt_finished",
  "dispatched",
  "usage_delta",
  "succeeded",
  "failed",
  "skipped",
  "partial_output",
  "late_completion",
  "paused",
  "resumed",
  "log_line",
  "degraded_routing",
  "task_decision",
] as const;
export type WorkflowEventKind = (typeof WORKFLOW_EVENT_KINDS)[number];
export { WORKFLOW_FAILURE_CATEGORIES, type WorkflowFailureCategory } from "../failures.ts";
export interface WorkflowEventRecord {
  type: WorkflowEventKind;
  taskId?: string;
  attemptId?: string;
  agentId?: string;
  inputFingerprint?: string;
  position?: string;
  value?: unknown;
  category?: WorkflowFailureCategory;
  retryable?: boolean;
  message?: string;
  eventId?: string;
  tokens?: number;
  route?: { provider: string; model: string; effort?: string };
  requestedRoute?: unknown;
  /** On a manifest: the run's agents route with Multi-provider on. */
  multiProvider?: boolean;
  /** Read only, on a manifest from earlier builds: "default" meant Multi-provider on. */
  mode?: string;
  revision?: string;
  data?: unknown;
  decisions?: WorkflowDecisionEntry[];
}
export type WorkflowRunRecord =
  | WorkflowOutputRecord
  | WorkflowDispatchRecord
  | WorkflowRunMetadataRecord
  | WorkflowEventRecord;
export interface WorkflowRecoveryIndex {
  outputsByCacheKey: Map<string, WorkflowOutputRecord>;
  dispatchesByCacheKey: Map<string, WorkflowDispatchRecord[]>;
  runMetadata?: WorkflowRunMetadataRecord;
  events: WorkflowEventRecord[];
  conflicts: Map<string, WorkflowOutputRecord[]>;
  diagnostics: string[];
  legacyInputs: Map<string, LegacyAgentInput>;
}

export function indexWorkflowRecords(records: WorkflowRunRecord[]): WorkflowRecoveryIndex {
  const recovered: WorkflowRecoveryIndex = {
    outputsByCacheKey: new Map(),
    dispatchesByCacheKey: new Map(),
    events: [],
    conflicts: new Map(),
    diagnostics: [],
    legacyInputs: new Map(),
  };
  const usageIds = new Set<string>();
  for (const record of records) {
    if (!isWorkflowRunRecord(record)) continue;
    if (record.type === "meta") {
      recovered.runMetadata = record;
      continue;
    }
    if (record.type === "started") {
      const dispatches = recovered.dispatchesByCacheKey.get(record.key) ?? [];
      dispatches.push(record);
      recovered.dispatchesByCacheKey.set(record.key, dispatches);
      continue;
    }
    let output: WorkflowOutputRecord | undefined;
    if (record.type === "result") output = record;
    else {
      if (record.type === "usage_delta" && record.eventId) {
        if (usageIds.has(record.eventId)) continue;
        usageIds.add(record.eventId);
      }
      recovered.events.push(record);
      if (
        (record.type === "succeeded" || record.type === "late_completion") &&
        record.taskId &&
        record.agentId
      ) {
        output = {
          type: "result",
          key: record.taskId,
          agentId: record.agentId,
          result: record.value,
        };
      }
      if (record.type === "dispatched" && record.taskId && record.agentId) {
        const dispatches = recovered.dispatchesByCacheKey.get(record.taskId) ?? [];
        dispatches.push({ type: "started", key: record.taskId, agentId: record.agentId });
        recovered.dispatchesByCacheKey.set(record.taskId, dispatches);
      }
    }
    if (!output) continue;
    const first = recovered.outputsByCacheKey.get(output.key);
    if (first) {
      const versions = recovered.conflicts.get(output.key) ?? [first];
      versions.push(output);
      recovered.conflicts.set(output.key, versions);
      recovered.diagnostics.push(`Conflicting success preserved for ${output.key}`);
    } else recovered.outputsByCacheKey.set(output.key, output);
  }
  return recovered;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isWorkflowRunRecord(value: unknown): value is WorkflowRunRecord {
  if (!isObject(value) || typeof value.type !== "string") return false;
  if (value.type === "meta") return true;
  if (value.type === "result" || value.type === "started") {
    return (
      typeof value.key === "string" &&
      typeof value.agentId === "string" &&
      (value.type !== "result" || Object.hasOwn(value, "result"))
    );
  }
  if (!WORKFLOW_EVENT_KINDS.some((kind) => kind === value.type)) return false;
  if (["succeeded", "late_completion"].includes(value.type)) {
    return (
      typeof value.taskId === "string" &&
      typeof value.agentId === "string" &&
      typeof value.attemptId === "string" &&
      Object.hasOwn(value, "value")
    );
  }
  if (value.type === "usage_delta") {
    return (
      typeof value.eventId === "string" &&
      typeof value.tokens === "number" &&
      Number.isFinite(value.tokens) &&
      value.tokens >= 0 &&
      isObject(value.route) &&
      typeof value.route.provider === "string" &&
      typeof value.route.model === "string"
    );
  }
  if (value.type === "task_decision") {
    return (
      typeof value.eventId === "string" &&
      Array.isArray(value.decisions) &&
      value.decisions.length > 0 &&
      value.decisions.every((entry) => {
        if (!isObject(entry) || typeof entry.taskId !== "string" || !isObject(entry.decision))
          return false;
        const decision = entry.decision;
        if (decision.action === "skip") return true;
        if (decision.action !== "retry") return false;
        if (decision.route === undefined) return true;
        const route = decision.route;
        return (
          isObject(route) &&
          PROVIDER_ID_VALUES.some((provider) => provider === route.provider) &&
          typeof route.model === "string" &&
          (route.effort === undefined ||
            EFFORT_LEVEL_VALUES.some((effort) => effort === route.effort))
        );
      })
    );
  }
  if (value.type === "failed") {
    return (
      typeof value.attemptId === "string" &&
      typeof value.message === "string" &&
      WORKFLOW_FAILURE_CATEGORIES.some((category) => category === value.category)
    );
  }
  return true;
}

interface JournalFrame {
  version: 6;
  sequence: number;
  length: number;
  checksum: string;
  payload: string;
}
function checksum(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}
function frameRecord(record: WorkflowRunRecord, sequence: number): string {
  const payload = JSON.stringify(record);
  return `${JSON.stringify({ version: 6, sequence, length: Buffer.byteLength(payload), checksum: checksum(payload), payload })}\n`;
}
function decodeRecord(
  line: string,
  sequence: number,
): { record: WorkflowRunRecord; sequence: number } {
  const decoded: unknown = JSON.parse(line);
  if (isWorkflowRunRecord(decoded)) return { record: decoded, sequence };
  if (
    !isObject(decoded) ||
    decoded.version !== 6 ||
    !Number.isSafeInteger(decoded.sequence) ||
    typeof decoded.sequence !== "number" ||
    decoded.sequence <= sequence ||
    typeof decoded.payload !== "string" ||
    decoded.length !== Buffer.byteLength(decoded.payload) ||
    decoded.checksum !== checksum(decoded.payload)
  ) {
    throw new Error("Invalid journal envelope, sequence, length or checksum");
  }
  const frame = decoded as unknown as JournalFrame;
  const record: unknown = JSON.parse(frame.payload);
  if (!isWorkflowRunRecord(record)) throw new Error("Invalid journal record");
  return { record, sequence: frame.sequence };
}
interface WriterState {
  tail: Promise<unknown>;
}
const writers = new Map<string, WriterState>();
function serialize<T>(path: string, action: () => Promise<T>): Promise<T> {
  let writer = writers.get(path);
  if (!writer) {
    writer = { tail: Promise.resolve() };
    writers.set(path, writer);
  }
  const next = writer.tail.catch(() => undefined).then(action);
  writer.tail = next;
  return next;
}
async function durableWrite(path: string, contents: string | Buffer, flags: string): Promise<void> {
  const file = await open(path, flags, 0o600);
  try {
    await file.writeFile(contents);
    await file.sync();
  } finally {
    await file.close();
  }
}

export class WorkflowRunLedger {
  private readonly fileLocation: string;
  private prepared = false;
  private sequence = 0;
  constructor(runFolder: string) {
    this.fileLocation = join(runFolder, "journal.jsonl");
  }

  recoverIndex(): Promise<WorkflowRecoveryIndex> {
    return serialize(this.fileLocation, async () => {
      const { records, diagnostics } = await this.readAndRepair();
      const recovered = indexWorkflowRecords(records);
      recovered.diagnostics.push(...diagnostics);
      const agents = new Map<string, string>();
      for (const [key, output] of recovered.outputsByCacheKey)
        if (key.startsWith("v5:")) agents.set(key, output.agentId);
      for (const [key, dispatches] of recovered.dispatchesByCacheKey)
        if (key.startsWith("v5:") && dispatches[0]) agents.set(key, dispatches[0].agentId);
      for (const [key, agentId] of agents) {
        const input = await readLegacyAgentInput(dirname(this.fileLocation), key, agentId);
        if (input) recovered.legacyInputs.set(key, input);
        else
          recovered.diagnostics.push(
            `Legacy input unavailable for ${key}; the original result remains preserved.`,
          );
      }
      return recovered;
    });
  }

  storeRecord(record: WorkflowRunRecord): Promise<void> {
    return serialize(this.fileLocation, async () => {
      if (!isWorkflowRunRecord(record)) throw new Error("Invalid workflow journal record");
      // Re-read when another ledger instance may have appended to this run.
      await this.readAndRepair();
      await durableWrite(this.fileLocation, frameRecord(record, ++this.sequence), "a");
    });
  }

  private async readAndRepair(): Promise<{
    records: WorkflowRunRecord[];
    diagnostics: string[];
  }> {
    if (!this.prepared) {
      await mkdir(dirname(this.fileLocation), { recursive: true, mode: 0o700 });
      this.prepared = true;
    }
    let document: Buffer;
    try {
      document = await readFile(this.fileLocation);
    } catch (failure) {
      if (isErrno(failure, "ENOENT")) return { records: [], diagnostics: [] };
      throw failure;
    }
    const records: WorkflowRunRecord[] = [];
    const valid: Buffer[] = [];
    const invalid: Buffer[] = [];
    const diagnostics: string[] = [];
    let offset = 0;
    let sequence = 0;
    while (offset < document.length) {
      const end = document.indexOf(10, offset);
      const bytes = document.subarray(offset, end < 0 ? document.length : end + 1);
      try {
        if (end < 0) throw new Error("Torn journal tail");
        const line = bytes.toString("utf8").trim();
        if (line) {
          const decoded = decodeRecord(line, sequence);
          records.push(decoded.record);
          sequence = decoded.sequence;
        }
        valid.push(bytes);
      } catch (error) {
        invalid.push(bytes);
        diagnostics.push(`Journal repair at byte ${offset}: ${String(error)}`);
      }
      offset += bytes.length;
    }
    this.sequence = sequence;
    if (invalid.length) {
      const quarantine = `${this.fileLocation}.quarantine-${randomUUID()}`;
      await durableWrite(quarantine, Buffer.concat(invalid), "wx");
      const repair: WorkflowEventRecord = {
        type: "log_line",
        message: `${diagnostics.join("; ")}; preserved in ${quarantine}`,
      };
      const temporary = `${this.fileLocation}.repair-${randomUUID()}`;
      await durableWrite(
        temporary,
        Buffer.concat([...valid, Buffer.from(frameRecord(repair, ++this.sequence))]),
        "wx",
      );
      await rename(temporary, this.fileLocation);
      await syncDirectory(dirname(this.fileLocation));
      records.push(repair);
    }
    return { records, diagnostics };
  }
}
