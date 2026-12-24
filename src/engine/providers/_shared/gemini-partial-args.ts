import { isRecord } from "@/kernel/std/value-guards.ts";

/**
 * Arguments of a function call that arrive across several stream frames. Each
 * `partialArgs` piece addresses one value by JSON path (`$.a.b[0]`); a string
 * value keeps growing while its piece carries `willContinue: true`.
 */
export interface PartialArgsAssembly {
  args: Record<string, unknown>;
  /** The text gathered so far for each path whose string is still arriving. */
  openStrings: Map<string, string>;
}

type PathSegment = string | number;
type Container = Record<PropertyKey, unknown>;

const PATH_SEGMENT = /\.([^.[\]]+)|\[(\d+)\]|\[(['"])(.*?)\3\]/g;
const UNSAFE_KEY = "__proto__";

export function createPartialArgsAssembly(args: Record<string, unknown>): PartialArgsAssembly {
  return { args, openStrings: new Map() };
}

export function applyPartialArgs(assembly: PartialArgsAssembly, pieces: unknown): void {
  if (!Array.isArray(pieces)) return;
  for (const piece of pieces) {
    if (!isRecord(piece) || typeof piece.jsonPath !== "string") continue;
    const path = piece.jsonPath;
    const segments = parseJsonPath(path);
    if (!segments) continue;
    if (typeof piece.stringValue === "string") {
      const text = (assembly.openStrings.get(path) ?? "") + piece.stringValue;
      writeAt(assembly.args, segments, text);
      if (piece.willContinue === true) assembly.openStrings.set(path, text);
      else assembly.openStrings.delete(path);
      continue;
    }
    const value = scalarValue(piece);
    if (value === undefined) continue;
    writeAt(assembly.args, segments, value);
    assembly.openStrings.delete(path);
  }
}

function scalarValue(piece: Record<string, unknown>): unknown {
  if (typeof piece.numberValue === "number") return piece.numberValue;
  if (typeof piece.boolValue === "boolean") return piece.boolValue;
  if ("nullValue" in piece) return null;
  return undefined;
}

/** Reads `$.key`, `$[0]` and `$['key']` steps; a path with anything else is skipped. */
function parseJsonPath(path: string): PathSegment[] | null {
  if (!path.startsWith("$")) return null;
  const rest = path.slice(1);
  const segments: PathSegment[] = [];
  let consumed = 0;
  for (const match of rest.matchAll(PATH_SEGMENT)) {
    if (match.index !== consumed) return null;
    consumed += match[0].length;
    const segment = match[2] !== undefined ? Number(match[2]) : (match[1] ?? match[4] ?? "");
    if (segment === UNSAFE_KEY) return null;
    segments.push(segment);
  }
  return consumed === rest.length && segments.length > 0 ? segments : null;
}

function writeAt(root: Record<string, unknown>, segments: PathSegment[], value: unknown): void {
  let node = root as Container;
  for (let index = 0; index < segments.length - 1; index++) {
    const key = segments[index] as PathSegment;
    const existing = node[key];
    if (existing !== null && typeof existing === "object") {
      node = existing as Container;
      continue;
    }
    const created: Container | unknown[] = typeof segments[index + 1] === "number" ? [] : {};
    node[key] = created;
    node = created as Container;
  }
  node[segments[segments.length - 1] as PathSegment] = value;
}
