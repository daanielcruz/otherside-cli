import { readFile, stat } from "node:fs/promises";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** A JSON object file no larger than `limit` bytes, or null for anything else. */
export async function readBoundedJson(
  path: string,
  limit: number,
): Promise<Record<string, unknown> | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > limit) return null;
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
