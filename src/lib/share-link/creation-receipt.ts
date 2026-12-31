import { createHash } from "node:crypto";
import { SHARE_BATCH_MAX } from "./policy";

/**
 * A request owns up to one batch of primary keys. The token is independent random
 * material, so knowing a receipt (or the whole share record) never recreates a URL.
 * The receipt survives until the last record in the batch has been removed.
 */
export function shareReceiptIds(session: { userId: string; currentTeamId: string | null }, requestId: string) {
  const scope = JSON.stringify([session.userId, session.currentTeamId, requestId.toLowerCase()]);
  const digest = createHash("sha256").update(scope).digest("hex");
  return Array.from({ length: SHARE_BATCH_MAX }, (_, index) => `shr-${digest}-${index}`);
}
