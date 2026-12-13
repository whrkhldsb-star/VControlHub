import { AppError } from "@/lib/errors";

const STATUS = { INVALID_INPUT: 400, FORBIDDEN: 403, CONFLICT: 409, INTERNAL_ERROR: 500, EXTERNAL_SERVICE_ERROR: 502 } as const;

/** What a failure reports instead of a message: the task state that won a conflict, what a partial batch created and left. */
export type DownloadOutcomeDetails = Record<string, string | readonly string[] | null | undefined>;

/**
 * An expected failure of a download operation. The downloads API answers it with the outcome rather than the API
 * error envelope: `details` when present, otherwise `{ error: message }`. Other `AppError`s thrown on the same paths
 * keep the envelope.
 */
export class DownloadOutcomeError extends AppError {
  declare readonly details?: DownloadOutcomeDetails;

  constructor(code: keyof typeof STATUS, message: string, details?: DownloadOutcomeDetails) {
    super({ code, message, status: STATUS[code], details });
    this.name = "DownloadOutcomeError";
  }
}
