import { DownloadOutcomeError } from "@/lib/downloads/outcome-error";
import { jsonResponse } from "@/lib/http/json-response";

/**
 * The body of an expected download failure: the outcome itself — a conflict can report the winning task state and a
 * partial batch exactly which URLs remain. Any other error is rethrown for `withApiRoute` and its envelope.
 */
export function downloadFailure(error: unknown): Response {
  if (!(error instanceof DownloadOutcomeError)) throw error;
  return jsonResponse(error.details ?? { error: error.message }, { status: error.status });
}
