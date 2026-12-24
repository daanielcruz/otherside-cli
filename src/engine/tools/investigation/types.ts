import type { z } from "zod";
import type { GitRepository } from "./git.ts";
import type { InvestigationScope } from "./scope.ts";

export interface InvestigationContext {
  scope: InvestigationScope;
  git: GitRepository;
  signal: AbortSignal;
}

export interface InvestigationTool<Input> {
  name: string;
  description: string;
  input: z.ZodType<Input>;
  run(input: Input, context: InvestigationContext): Promise<string>;
}
