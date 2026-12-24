import type {
  AskAnswerPayload,
  SkillProgressItem,
  TranscriptImage,
} from "@/engine/session/record/types.ts";
import type { AgentMessage } from "@/kernel/std/types/agent-message.ts";
import type { TurnNoticeLevel } from "@/kernel/std/types/events.ts";
import type { GoalVerdict } from "@/kernel/std/types/goal-verdict.ts";
import type { TranscriptReading } from "@/ui/transcript/presentation.ts";
import type { ToolEntryData } from "@/ui/transcript/string-view-tool.ts";
import type { ToolPayload, ToolStatus } from "@/ui/transcript/tool-render/types.ts";

/** Where a task a spoken request started stands, as its one row in the conversation says. */
export type SpokenTaskState = "running" | "needs you" | "done" | "failed" | "stopped";

/**
 * One entry of the rendered conversation document. The store projects
 * transcript records into this shape; the transcript component decides which
 * prefix of them has settled and lays each one out into terminal rows. An entry
 * that names a reading shows only in that one.
 */
export type SettledEntry = SettledEntryContent & { readonly shownIn?: TranscriptReading };

type SettledEntryContent =
  | {
      readonly kind: "user";
      readonly text: string;
      readonly anchor?: string;
      readonly images?: readonly TranscriptImage[];
    }
  | { readonly kind: "assistant"; readonly text: string; readonly continuation?: boolean }
  | { readonly kind: "tool"; readonly data: ToolEntryData }
  | { readonly kind: "thinking"; readonly text: string; readonly detailOnly?: boolean }
  | {
      readonly kind: "system";
      readonly text: string;
      readonly isError: boolean;
      readonly level?: TurnNoticeLevel;
    }
  | { readonly kind: "api_error"; readonly text: string }
  | {
      readonly kind: "bash_input";
      readonly text: string;
      readonly payload: ToolPayload | null;
      readonly status: ToolStatus;
      /** How long the command has run, while it still runs in the foreground. */
      readonly elapsedMs?: number;
    }
  | { readonly kind: "slash_error"; readonly text: string }
  | { readonly kind: "retry"; readonly text: string; readonly input?: string }
  | { readonly kind: "command_output"; readonly text: string }
  | { readonly kind: "quota_gutter"; readonly text: string }
  | { readonly kind: "ask_answer"; readonly text: string; readonly payload?: AskAnswerPayload }
  | { readonly kind: "task_notice"; readonly text: string; readonly isError: boolean }
  | {
      readonly kind: "agent_message";
      readonly message: AgentMessage;
      readonly conversation?: string;
    }
  | { readonly kind: "goal_status"; readonly verdict: GoalVerdict }
  | { readonly kind: "instructions_loaded"; readonly displayPath: string }
  | { readonly kind: "voice_line"; readonly speaker: string; readonly text: string }
  | {
      readonly kind: "skill";
      readonly text: string;
      readonly skillName?: string;
      readonly isError: boolean;
      readonly progress?: readonly SkillProgressItem[];
      readonly isActive?: boolean;
    }
  | {
      readonly kind: "compaction";
      readonly text: string;
      readonly isError: boolean;
      readonly filesRead: readonly { path: string; numLines: number }[];
    }
  | { readonly kind: "compact_done"; readonly text: string }
  | {
      readonly kind: "spoken";
      readonly speaker: "user" | "model";
      /** The words said aloud; empty on the rest of a model line begun in an earlier entry. */
      readonly said: string;
      /** What came in writing beyond the words said, folded under them in the compact reading. */
      readonly written: string;
    }
  | { readonly kind: "spoken_task"; readonly title: string; readonly state: SpokenTaskState };
