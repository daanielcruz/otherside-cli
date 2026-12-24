export {
  type WindowRequest as ComputerUseInput,
  windowRequest as computerUseInput,
} from "@/engine/computer-use/objective.ts";

export function windowInputError(path: readonly PropertyKey[] = []): string {
  const [field, index] = path;
  const location = typeof field === "string" ? ` in ${field}` : "";
  const item = typeof index === "number" ? ` (item ${index + 1})` : "";
  return `Invalid Computer Use request${location}${item}. No approval was requested. Check the fields for this action and omit sensitive values.`;
}
