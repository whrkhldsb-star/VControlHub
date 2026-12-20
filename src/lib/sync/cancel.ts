/**
 * Cancelling a running sync.
 *
 * A run belongs to the process that claimed it, which may not be the one that
 * answers the request. The request therefore leaves a mark on the job row
 * (`cancelRequestedAt`) and the runner, which looks at its row every few
 * seconds, stops the transfer, cleans up on both servers as after any run, and
 * records the run as cancelled. The mark is addressed to that one run: every
 * update that changes which run owns the job (claim, settlement, recovery)
 * clears it, and `lastSyncResult` keeps describing the last finished run.
 */

/** A job's last result after its run was cancelled. */
export const SYNC_CANCELLED_RESULT = "Cancelled";
/** How often a runner looks for the mark. */
export const SYNC_CANCEL_POLL_MS = 5_000;

export class SyncCancelledError extends Error {
  constructor() {
    super(SYNC_CANCELLED_RESULT);
    this.name = "SyncCancelledError";
  }
}
