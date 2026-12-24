export const WORKFLOW_FAILURE_CATEGORIES = [
  "error",
  "refusal",
  "quota_or_routing",
  "schema",
  "cancelled",
] as const;
export type WorkflowFailureCategory = (typeof WORKFLOW_FAILURE_CATEGORIES)[number];

export class WorkflowAgentFailure extends Error {
  constructor(
    message: string,
    readonly category: WorkflowFailureCategory,
    readonly attemptId: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "WorkflowAgentFailure";
  }
}

export function isWorkflowAgentFailure(error: unknown): error is {
  message: string;
  category: WorkflowFailureCategory;
  attemptId: string;
  retryable?: boolean;
} {
  return (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    "attemptId" in error &&
    typeof error.attemptId === "string" &&
    "category" in error &&
    WORKFLOW_FAILURE_CATEGORIES.some((category) => category === error.category)
  );
}
