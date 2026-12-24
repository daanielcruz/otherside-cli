import { manageWindow } from "@/engine/computer-use/mission.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import schema from "@/harness/tools/ComputerUse/tool.json" with { type: "json" };
import { computerUseInput, windowInputError } from "./input.ts";

export const ComputerUse: ToolHandler = {
  schema,
  isConcurrencySafe: false,
  steerValidationError(input) {
    const parsed = computerUseInput.safeParse(input);
    return windowInputError(parsed.error?.issues[0]?.path);
  },
  render: {
    summarizeArgs(input) {
      const parsed = computerUseInput.safeParse(input);
      return parsed.success ? parsed.data.action : "Invalid request";
    },
  },
  run(call, ctx) {
    return manageWindow(call, ctx);
  },
};
