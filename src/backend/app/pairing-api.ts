import { callCortex } from "@/backend/shared/api.ts";

export interface UnpairInput {
  cli_device_id: string;
  app_device_id?: string;
}

export interface UnpairResult {
  removed?: boolean;
  revoked?: boolean;
}

export function unpair(input: UnpairInput): Promise<UnpairResult> {
  return callCortex<UnpairResult>("/v1/pairings/unpair", input);
}
