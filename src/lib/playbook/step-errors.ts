import type { PlaybookStepSummaryCode } from "./types";

/**
 * Raised when a reclaimed run finds a step whose non-idempotent side effect was
 * already dispatched (see {@link markSideEffectDispatched}).
 *
 * This has to be distinguishable from an ordinary step failure. `step.retry` may
 * be up to 5, and the retry loop's `onRetry` deletes the step's row so the next
 * attempt starts clean — which would delete the very marker the guard reads and
 * then re-fire the webhook/notification the guard just refused to send. So
 * {@link executeWithRetries} treats this error as terminal: no retry, no splice.
 */
export class NonRetryableStepError extends Error {}

/**
 * What a step failure is, for the page to word in the reader's language. The message stays the English detail the
 * audit trail and logs keep; the code is what the run history shows (with a link to the command request).
 */
export function coded<E extends Error>(error: E, summaryCode: PlaybookStepSummaryCode): E {
  (error as E & { summaryCode?: PlaybookStepSummaryCode }).summaryCode = summaryCode;
  return error;
}

export function summaryCodeOf(error: unknown): PlaybookStepSummaryCode | undefined {
  return error instanceof Error ? (error as Error & { summaryCode?: PlaybookStepSummaryCode }).summaryCode : undefined;
}

/**
 * A timed-out command was cancelled but never confirmed terminal: it may still
 * be running on the target. Retrying would start a second copy of a possibly
 * non-idempotent command concurrently, so the step fails without retrying.
 */
export class CommandOutcomeUnknownError extends NonRetryableStepError {
  readonly summaryCode: PlaybookStepSummaryCode = "command_outcome_unknown";
  constructor(message: string) {
    super(message);
    this.name = "CommandOutcomeUnknownError";
  }
}
