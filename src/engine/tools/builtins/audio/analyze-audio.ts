import { isAbsolute } from "node:path";
import { resolveAudioAnalysis } from "@/engine/providers/audio-analysis.ts";
import { loadAudio } from "@/engine/tools/builtins/audio/load-audio.ts";
import {
  isNetworkSharePath,
  NETWORK_SHARE_PATH_ERROR,
} from "@/engine/tools/builtins/path-guards.ts";
import { filePathSegment, type ToolHandler } from "@/engine/tools/contract.ts";
import AnalyzeAudioSchema from "@/harness/tools/AnalyzeAudio/tool.json" with { type: "json" };
import { withRegularFile } from "@/kernel/std/fs/read-regular-file.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

function inputPath(input: unknown): string {
  return isRecord(input) && typeof input.file_path === "string" ? input.file_path : "";
}

export const AnalyzeAudio: ToolHandler = {
  schema: AnalyzeAudioSchema,
  isConcurrencySafe: true,
  render: {
    userFacingLabel: () => "Analyze audio",
    summarizeArgs: inputPath,
    summarizeArgSegments: (input) => [filePathSegment(inputPath(input))],
  },
  async run(call, ctx) {
    const error = (content: string) => ({ tool_use_id: call.id, content, is_error: true });
    const capability = resolveAudioAnalysis(ctx);
    if (!capability)
      return error("AnalyzeAudio is unavailable for the current provider/model route");
    const filePath = inputPath(call.input);
    if (isNetworkSharePath(filePath)) return error(NETWORK_SHARE_PATH_ERROR);
    if (!isAbsolute(filePath)) return error("file_path must be absolute");
    if (
      !isRecord(call.input) ||
      typeof call.input.prompt !== "string" ||
      !call.input.prompt.trim()
    ) {
      return error("A nonempty analysis or transcription prompt is required");
    }
    try {
      const audio = await withRegularFile(filePath, ctx.abortSignal, loadAudio);
      ctx.abortSignal?.throwIfAborted();
      const result = await capability.analyze({ ...audio, prompt: call.input.prompt }, ctx);
      ctx.abortSignal?.throwIfAborted();
      if (!result.text.trim()) return error("Audio analysis returned empty text");
      return { tool_use_id: call.id, content: result.text };
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : String(cause));
    }
  },
};
