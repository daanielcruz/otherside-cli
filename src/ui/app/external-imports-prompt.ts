import { askGroup } from "@/kernel/channels/ask.ts";
import {
  externalImports,
  externalImportsDecision,
  recordExternalImportsDecision,
} from "@/kernel/storage/memory/external-imports.ts";
import { loadSessionInstructions } from "@/kernel/storage/memory/loader.ts";

const LISTED_IN_FULL = 8;
const LISTED_WHEN_CUT = 6;
const ALLOW_LABEL = "Yes, allow external imports";
const REFUSE_LABEL = "No, disable external imports";

/** The question, listing the imports it is about; a long list shows its head and a count. */
export function externalImportsQuestion(paths: readonly string[]): string {
  const shown = paths.length <= LISTED_IN_FULL ? paths : paths.slice(0, LISTED_WHEN_CUT);
  const hidden = paths.length - shown.length;
  const lines = [
    "Allow external OTHERSIDE.md file imports?",
    "",
    "This project's OTHERSIDE.md or .otherside/rules imports files outside the current working directory. Never allow this for third-party repositories.",
    "",
    "External imports:",
    ...shown.map((path) => `  ${path}`),
  ];
  if (hidden > 0) {
    lines.push(`  … +${hidden} ${hidden === 1 ? "import" : "imports"} not shown.`);
    lines.push("  Yes covers those too, plus any this project adds later.");
  }
  lines.push(
    "",
    "Important: Only use Otherside with files you trust. Accessing untrusted files may pose security risks.",
  );
  return lines.join("\n");
}

/**
 * Asks once per project whether its instruction files may import files from
 * outside the working directory, and keeps the answer. Until it is allowed,
 * those imports stay unloaded; closing the question refuses them.
 */
export async function askAboutExternalImports(cwd: string): Promise<void> {
  if (externalImportsDecision(cwd) !== undefined) return;
  const { files } = loadSessionInstructions(cwd, { externalImports: true });
  const paths = [...new Set(externalImports(files, cwd).map((file) => file.path))];
  if (paths.length === 0) return;
  const result = await askGroup([
    {
      question: externalImportsQuestion(paths),
      header: "External imports",
      multiSelect: false,
      allowFreeform: false,
      allowChat: false,
      options: [
        { label: REFUSE_LABEL, description: "" },
        { label: ALLOW_LABEL, description: "" },
      ],
    },
  ]);
  const allowed = !result.declined && result.answers[0]?.answer === ALLOW_LABEL;
  await recordExternalImportsDecision(cwd, allowed ? "allowed" : "refused");
}
