import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

interface CacheReplayState {
  prevKey: string;
  callIndex: number;
}

export interface CacheExecutionScope {
  path: string;
  legacyPath: string;
  chain: CacheReplayState;
  callIndex: number;
  operationIndex: number;
}

function mergeCacheBranchKeys(path: string, prevKey: string, branchKeys: string[]): string {
  const digest = createHash("sha256")
    .update("workflow-cache-branches\0")
    .update(path)
    .update("\0")
    .update(prevKey)
    .update("\0")
    .update(JSON.stringify(branchKeys))
    .digest("hex");
  return `branch:${digest}`;
}

export interface WorkflowCacheReplay {
  activeScope: () => CacheExecutionScope;
  runInScope: <Result>(scope: CacheExecutionScope, action: () => Result) => Result;
  runBatch: <Item, Result>(
    kind: "parallel" | "pipeline",
    identity: string,
    items: readonly Item[],
    runItem: (item: Item, index: number) => Promise<Result>,
  ) => Promise<Result[]>;
}

export function createWorkflowCacheReplay(): WorkflowCacheReplay {
  const rootCacheScope: CacheExecutionScope = {
    path: "root",
    legacyPath: "root",
    chain: { prevKey: "", callIndex: 0 },
    callIndex: 0,
    operationIndex: 0,
  };
  const cacheScopeStorage = new AsyncLocalStorage<CacheExecutionScope>();
  const activeScope = (): CacheExecutionScope => cacheScopeStorage.getStore() ?? rootCacheScope;
  const runInScope = <Result>(scope: CacheExecutionScope, action: () => Result): Result =>
    cacheScopeStorage.run(scope, action);

  const runBatch = async <Item, Result>(
    kind: "parallel" | "pipeline",
    identity: string,
    items: readonly Item[],
    runItem: (item: Item, index: number) => Promise<Result>,
  ): Promise<Result[]> => {
    const parent = activeScope();
    const operationIndex = parent.operationIndex;
    parent.operationIndex += 1;
    const operationPath = `${parent.legacyPath}/${kind}:${operationIndex}:${identity}`;
    const taskPath = `${parent.path}/${kind}:${operationIndex}`;
    const parentPrevKey = parent.chain.prevKey;
    const scopes = items.map<CacheExecutionScope>((_, index) => ({
      path: `${taskPath}/item:${index}`,
      legacyPath: `${operationPath}/item:${index}`,
      chain: { prevKey: parentPrevKey, callIndex: 0 },
      callIndex: 0,
      operationIndex: 0,
    }));
    const results = await Promise.all(
      items.map((item, index) => cacheScopeStorage.run(scopes[index]!, () => runItem(item, index))),
    );
    parent.chain.prevKey = mergeCacheBranchKeys(
      operationPath,
      parentPrevKey,
      scopes.map((scope) => scope.chain.prevKey),
    );
    return results;
  };

  return { activeScope, runInScope, runBatch };
}
