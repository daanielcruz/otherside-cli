import COMMUNICATING_LEAN_MD from "@/harness/core/text-output/communicating-lean.md" with {
  type: "text",
};

const CONFIRM_FIRST_TOKEN = "_CONFIRM_FIRST_";
const CONFIRM_FIRST =
  "For actions that are hard to reverse or outward-facing, confirm first unless durably authorized or explicitly told to proceed without asking; approval in one context doesn't extend to the next. ";

export function communicatingLean(confirmsRiskyActions: boolean): string {
  return COMMUNICATING_LEAN_MD.trimEnd().replace(
    CONFIRM_FIRST_TOKEN,
    confirmsRiskyActions ? CONFIRM_FIRST : "",
  );
}
