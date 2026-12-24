import {
  boolField,
  fieldOf,
  fieldsOf,
  floatField,
  floatOf,
  messageField,
  nestedFields,
  packedVarintField,
  readFields,
  stringField,
  textOf,
  varintField,
} from "./protobuf.ts";

/** `CascadeRunStatus` wire numbers. */
export const RUN_STATUS = { IDLE: 1, RUNNING: 2, CANCELING: 3 } as const;
export type RunStatus = keyof typeof RUN_STATUS;

/** `CortexStepStatus` wire numbers. */
export const STEP_STATUS = { PENDING: 1, RUNNING: 2, DONE: 3, GENERATING: 8 } as const;
export type StepStatus = keyof typeof STEP_STATUS;

/** `ExecutorTerminationReason` wire numbers. */
export const TERMINATION_REASON = { USER_CANCELED: 2, NO_TOOL_CALL: 4 } as const;
export type TerminationReason = keyof typeof TERMINATION_REASON;

/** One step of the session's work as the voice service is told of it. */
export interface ReportedStep {
  status: StepStatus;
  toolCall?: { name: string; argumentsJson: string };
  userInput?: { text: string; tags: readonly string[] };
  modelResponse?: { text: string; toolNames: readonly string[] };
  toolTitle?: { prefix: string; text: string };
}

export interface StateUpdate {
  trajectoryId: string;
  status: RunStatus;
  termination?: TerminationReason;
  /** Steps that changed, each with its position, and how many steps exist. */
  steps?: { changed: ReadonlyArray<{ index: number; step: ReportedStep }>; total: number };
  /** Error reported on the trajectory when a turn fails. */
  error?: { message: string };
}

function stepMessage(step: ReportedStep): Buffer {
  return messageField(2, [
    varintField(4, STEP_STATUS[step.status]),
    ...(step.toolCall
      ? [
          messageField(5, [
            messageField(4, [
              stringField(2, step.toolCall.name),
              stringField(3, step.toolCall.argumentsJson),
            ]),
          ]),
        ]
      : []),
    ...(step.userInput
      ? [
          messageField(19, [
            messageField(3, [stringField(1, step.userInput.text)]),
            ...step.userInput.tags.map((tag) => stringField(16, tag)),
          ]),
        ]
      : []),
    ...(step.modelResponse
      ? [
          messageField(20, [
            ...(step.modelResponse.text === "" ? [] : [stringField(1, step.modelResponse.text)]),
            ...step.modelResponse.toolNames.map((name) => messageField(7, [stringField(2, name)])),
          ]),
        ]
      : []),
    ...(step.toolTitle
      ? [
          messageField(140, [
            messageField(2, [
              messageField(3, [
                ...(step.toolTitle.prefix === "" ? [] : [stringField(5, step.toolTitle.prefix)]),
                messageField(9, [stringField(1, step.toolTitle.text)]),
              ]),
            ]),
          ]),
        ]
      : []),
  ]);
}

/** One `StreamAgentStateUpdatesResponse`. */
export function stateUpdateResponse(update: StateUpdate): Buffer {
  const steps = update.steps;
  const trajectoryParts: Buffer[] = [
    ...(steps
      ? [
          messageField(1, [
            ...(steps.changed.length === 0
              ? []
              : [
                  packedVarintField(
                    1,
                    steps.changed.map((entry) => entry.index),
                  ),
                ]),
            ...steps.changed.map((entry) => stepMessage(entry.step)),
            ...(steps.total === 0 ? [] : [varintField(3, steps.total)]),
          ]),
        ]
      : []),
    ...(update.error
      ? [
          messageField(7, [
            stringField(1, update.error.message),
            stringField(2, update.error.message),
          ]),
        ]
      : []),
  ];
  return messageField(1, [
    stringField(2, update.trajectoryId),
    varintField(3, RUN_STATUS[update.status]),
    ...(update.termination
      ? [messageField(6, [varintField(1, TERMINATION_REASON[update.termination])])]
      : []),
    ...(trajectoryParts.length > 0 ? [messageField(7, trajectoryParts)] : []),
  ]);
}

export interface CatalogModel {
  label: string;
  modelNumber: number;
  supportsImages: boolean;
  quota: { remainingFraction: number; resetSeconds: number } | null;
  tagTitle: string;
  tagDescription: string;
  mimeTypes: readonly string[];
  modelId: string;
}

export interface ModelCatalog {
  models: readonly CatalogModel[];
  sorts: ReadonlyArray<{ name: string; groups: ReadonlyArray<readonly string[]> }>;
  defaultModelNumber: number | null;
}

function catalogModel(model: CatalogModel): Buffer {
  return messageField(1, [
    stringField(1, model.label),
    messageField(2, [varintField(1, model.modelNumber)]),
    ...(model.supportsImages ? [boolField(5, true)] : []),
    ...(model.quota
      ? [
          messageField(15, [
            ...(model.quota.remainingFraction === 0
              ? []
              : [floatField(1, model.quota.remainingFraction)]),
            messageField(2, [varintField(1, model.quota.resetSeconds)]),
          ]),
        ]
      : []),
    ...(model.tagTitle === "" ? [] : [stringField(16, model.tagTitle)]),
    ...(model.tagDescription === "" ? [] : [stringField(17, model.tagDescription)]),
    ...model.mimeTypes.map((mime) => messageField(18, [stringField(1, mime), boolField(2, true)])),
    stringField(21, model.modelId),
  ]);
}

/** One `CascadeModelConfigData`. */
export function modelCatalogResponse(catalog: ModelCatalog): Buffer {
  return Buffer.concat([
    ...catalog.models.map(catalogModel),
    ...catalog.sorts.map((sort) =>
      messageField(2, [
        stringField(1, sort.name),
        ...sort.groups.map((labels) =>
          messageField(
            2,
            labels.map((label) => stringField(2, label)),
          ),
        ),
      ]),
    ),
    ...(catalog.defaultModelNumber === null
      ? []
      : [messageField(3, [messageField(1, [varintField(1, catalog.defaultModelNumber)])])]),
  ]);
}

export interface SpeechClip {
  mimeType: string;
  data: Buffer;
  durationSeconds: number;
}

/** The work the voice hands over: a user message for the session's own agent. */
export interface WorkMessage {
  conversationId: string;
  text: string;
  /** The user's utterances as the service received them. */
  clips: SpeechClip[];
  tags: string[];
}

/** Reads one `SendUserCascadeMessageRequest`. */
export function readWorkMessage(request: Buffer): WorkMessage {
  const fields = readFields(request);
  return {
    conversationId: textOf(fieldOf(fields, 1)),
    text: fieldsOf(fields, 2)
      .map((item) => textOf(fieldOf(item.bytes ? readFields(item.bytes) : [], 1)))
      .join(""),
    clips: fieldsOf(fields, 14).map((media) => {
      const clip = media.bytes ? readFields(media.bytes) : [];
      return {
        mimeType: textOf(fieldOf(clip, 1)),
        data: fieldOf(clip, 2)?.bytes ?? Buffer.alloc(0),
        durationSeconds: floatOf(fieldOf(clip, 7)),
      };
    }),
    tags: fieldsOf(fields, 21).map(textOf),
  };
}

/** How many of the session's last steps a `StreamAgentStateUpdatesRequest` asks for. */
export function requestedHistorySteps(request: Buffer): number | null {
  const bounds = nestedFields(readFields(request), 3);
  const start = fieldOf(bounds, 1);
  if (!start) return null;
  const index = start.low | 0;
  return index < 0 ? -index : null;
}
