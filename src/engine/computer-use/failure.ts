const unknownFailure = {
  code: "unknown",
  message: "Unexpected failure. Check the display and Computer Use permissions.",
  refusals: [],
} as const;

// Match complete diagnostics only. Neither helper output nor window text is display text.
const failures = [
  {
    code: "safety_stop",
    message: "The safety check stopped this task. Review the action before trying again.",
    refusals: [],
  },
  { code: "model_stopped", message: "The model could not continue.", refusals: [] },
  {
    code: "screen_recording",
    message: "macOS Screen Recording permission missing. Check Privacy & Security.",
    refusals: ["Screen Recording permission is required."],
  },
  {
    code: "accessibility_permission",
    message: "macOS Accessibility permission missing. Check Privacy & Security.",
    refusals: ["Accessibility permission is required."],
  },
  {
    code: "screen_changed",
    message: "The screen target changed. Observe again before input.",
    refusals: ["The screen target changed. Observe again before input."],
  },
  { code: "limit", message: "Reached the time, action, model call or idle limit.", refusals: [] },
  {
    code: "cancelled",
    message: "Task stopped. Check the screen before repeating an action.",
    refusals: ["Stopped by the user."],
  },
  {
    code: "paused",
    message: "Paused: the user took over.",
    refusals: ["Paused: the user took over.", "Paused: the user is using the Mac."],
  },
  {
    code: "invalid_input",
    message: "The helper rejected the screen command.",
    refusals: [
      "Invalid Computer Use command.",
      "Invalid screen target.",
      "Invalid screen input command.",
      "Unexpected observation arguments.",
      "Incomplete pointer gesture.",
      "Unsupported key.",
      "Invalid or repeated key modifier.",
      "A supported key is required.",
      "Drag needs distinct endpoints.",
      "Scroll needs a nonzero delta within ±1200 pixels per axis.",
      "Type requires 1 to 2000 characters without control codes or line breaks.",
    ],
  },
  {
    code: "secure_input",
    message: "Secure keyboard input detected. Finish the secure interaction manually.",
    refusals: ["Secure keyboard input is active.", "Cannot type into a secure text field."],
  },
  {
    code: "protected_content",
    message: "Protected app or sensitive content. Continue manually.",
    refusals: [
      "Protected content or a sensitive prompt prevents computer use.",
      "Computer use is unavailable for this protected application.",
      "Computer use cannot target its own application or terminal.",
      "Protected input is not allowed.",
      "Private browsing windows are not available to Computer Use.",
    ],
  },
  {
    code: "capture_failed",
    message: "Display capture failed. Check display availability and Screen Recording access.",
    refusals: [
      "The selected display is unavailable.",
      "Cannot enumerate on-screen windows. Check Screen Recording access.",
      "Cannot capture the selected window. Check Screen Recording access.",
      "Invalid window geometry.",
      "Cannot verify the window image dimensions.",
      "Cannot render the window image.",
      "Cannot create a JPEG encoder.",
      "Cannot encode the window image.",
      "The live screen stream is unavailable.",
      "No live screen stream is running.",
    ],
  },
  {
    code: "realtime_refused",
    message: "ChatGPT refused the realtime screen session. Check the ChatGPT sign-in for Codex.",
    refusals: [],
  },
  {
    code: "realtime_lost",
    message: "The realtime screen connection failed or closed.",
    refusals: [],
  },
  {
    code: "access_denied",
    message: "Computer Use access denied. Check local authorization for this task.",
    refusals: [
      "Computer use is not enabled for this operation.",
      "Computer use is not enabled for this caller and application.",
      "Cannot verify the calling application's identity.",
    ],
  },
  {
    code: "unsupported_system",
    message: "Computer Use needs macOS 14 or later.",
    refusals: ["Computer Use requires macOS 14 or later."],
  },
  {
    code: "helper_unavailable",
    message: "No valid response from the Computer Use helper. Check the CLI installation.",
    refusals: [
      "The macOS Computer Use helper is not included in this build.",
      "Computer Use helper timed out.",
      "Computer Use helper closed.",
      "Computer Use helper returned invalid JSON.",
      "Invalid Computer Use helper response.",
      "Unexpected Computer Use helper output.",
      "Computer Use helper response is too large.",
    ],
  },
  unknownFailure,
] as const;

export type WindowFailureCode = (typeof failures)[number]["code"];

export const windowFailureCodes: readonly WindowFailureCode[] = failures.map(({ code }) => code);

export function isWindowFailureCode(value: unknown): value is WindowFailureCode {
  return windowFailureCodes.some((code) => code === value);
}

export function windowRefusalCode(content: unknown): WindowFailureCode {
  return (
    failures.find(({ refusals }) => refusals.some((text) => text === content))?.code ?? "unknown"
  );
}

function failureFor(code: WindowFailureCode) {
  return failures.find((failure) => failure.code === code) ?? unknownFailure;
}

export function windowFailureMessage(code: WindowFailureCode): string {
  return failureFor(code).message;
}

function detail({ code, message }: (typeof failures)[number]) {
  return `[${code}] ${message}`;
}

export function windowFailureDetail(code: WindowFailureCode): string {
  return detail(failureFor(code));
}

export function windowFailureFromContent(content: unknown): WindowFailureCode | undefined {
  if (typeof content !== "string") return;
  const prefix = /^Computer Use: (?:blocked|limit|cancelled|stopped for safety)\. /.exec(content);
  if (!prefix) return;
  return failures.find((failure) =>
    content.startsWith(`${detail(failure)} Stopped while `, prefix[0].length),
  )?.code;
}
