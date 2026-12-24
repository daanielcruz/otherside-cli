import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

// No response preserves a verified cache; explicit denials remove models from it.
export async function verifyCatalogRoutes<Route>(
  candidates: readonly Route[],
  concurrency: number,
  probe: (route: Route) => Promise<boolean | null>,
): Promise<Route[] | null> {
  if (!candidates.length) return null;
  const pending = candidates.entries();
  const results: (boolean | null)[] = [];
  async function worker() {
    for (const [index, route] of pending) results[index] = await probe(route);
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  if (results.every((result) => result === null)) return null;
  return candidates.filter((_, index) => results[index]);
}

interface CatalogSource<Credential, Route> {
  file: string;
  version: number;
  credential(): Credential | null;
  key(credential: Credential): string;
  discover(credential: Credential, signal?: AbortSignal): Promise<readonly Route[] | null>;
  publish(routes: readonly Route[] | null): void;
}

interface CatalogState<Route> {
  path: string;
  key: string;
  routes: readonly Route[] | null;
  refreshed: boolean;
  pending?: Promise<boolean>;
}

export function createVerifiedCatalog<Credential, Route extends { id: string }>(
  source: CatalogSource<Credential, Route>,
) {
  let state: CatalogState<Route> | null = null;

  function clear(): void {
    state = null;
    source.publish(null);
  }

  function readCache(path: string, key: string): readonly Route[] | null {
    try {
      const data: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isRecord(data) || data.version !== source.version || data.key !== key) return null;
      const rows = data.routes;
      if (
        !Array.isArray(rows) ||
        !rows.length ||
        !rows.every(
          (row) =>
            isRecord(row) &&
            typeof row.id === "string" &&
            typeof row.displayName === "string" &&
            Array.isArray(row.efforts),
        )
      )
        return null;
      return rows;
    } catch {
      return null;
    }
  }

  function current(credential: Credential | null): CatalogState<Route> | null {
    if (!credential) {
      if (state) clear();
      return null;
    }
    const key = source.key(credential);
    const path = join(configRoot(), source.file);
    if (state?.key !== key || state.path !== path) {
      state = { key, path, routes: readCache(path, key), refreshed: false };
      source.publish(state.routes);
    }
    return state;
  }

  function read(): readonly Route[] | null {
    return current(source.credential())?.routes ?? null;
  }

  async function refresh(
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const credential = source.credential();
    const active = current(credential);
    if (!credential || !active || options.signal?.aborted) return false;
    if (active.pending) return active.pending;
    if (active.refreshed && !options.force) return true;
    active.refreshed = false;
    active.pending = source
      .discover(credential, options.signal)
      .then((routes) => {
        if (routes === null || options.signal?.aborted || current(source.credential()) !== active)
          return false;
        active.routes = routes;
        active.refreshed = routes.length > 0;
        source.publish(routes);
        try {
          const data = { version: source.version, key: active.key, updatedAt: Date.now(), routes };
          atomicWriteFileSync(active.path, JSON.stringify(data, null, 2));
        } catch {
          // A read-only config directory still permits a verified in-memory list.
        }
        return active.refreshed;
      })
      .catch(() => false)
      .finally(() => {
        delete active.pending;
      });
    return active.pending;
  }

  return { read, refresh, clear };
}
