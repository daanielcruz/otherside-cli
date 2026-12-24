import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface AudioAnalysisInput {
  data: string;
  mediaType: "audio/mpeg";
  prompt: string;
}

/** The analysis as the provider returned it; a caller publishes only nonempty text. */
export interface AudioAnalysisResult {
  text: string;
}

export interface AudioAnalysisCapability {
  readonly models: readonly string[];
  readonly analyze: (
    input: AudioAnalysisInput,
    ctx: RequestContext,
  ) => Promise<AudioAnalysisResult>;
}
