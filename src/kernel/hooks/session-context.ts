export interface HookSessionContext {
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  agentType?: string;
}

let readContext: () => HookSessionContext = () => ({ cwd: process.cwd() });

export function readHookSessionContext(): HookSessionContext {
  return readContext();
}

export function registerHookSessionContext(provider: () => HookSessionContext): () => void {
  const previous = readContext;
  readContext = provider;
  return () => {
    if (readContext === provider) readContext = previous;
  };
}
