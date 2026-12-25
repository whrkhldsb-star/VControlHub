/**
 * A token this hub issued that is still presented after it stopped working: revoked, expired, or its owner
 * disabled. Whoever revoked an outside agent's token learns whether that agent keeps trying, and from where.
 *
 * At most one record per token and hour, also across processes: the check and the insert hold a transaction lock
 * on the token. Nobody waits for it: the request is answered with its 401 at once, and a failed write is logged and
 * changes nothing about that answer. A string that matches no token leaves no record: anyone can send one, and the
 * unknown-credential counter turns such a client away instead.
 */
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import type { RefusedApiToken } from "./api-token-verification";
import { writeAuditLog } from "./audit-log";

const logger = createLogger("api-token");

export const REFUSED_API_TOKEN_ACTION = "api_token.refused";
const RECORD_INTERVAL_MS = 60 * 60 * 1000;
/** Tokens this process recorded, or found recorded, within the interval: a burst of retries costs no transaction. */
const recentlyRecorded = new Map<string, number>();
const RECENT_LIMIT = 1_000;

/** Records the refusal unless the token already has one within the hour. True when this call wrote it. */
export async function recordRefusedApiToken(refused: RefusedApiToken, ip: string | null, now = new Date()): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "api-token-refused", refused.tokenId);
    const recent = await tx.auditLog.findFirst({
      where: {
        action: REFUSED_API_TOKEN_ACTION,
        createdAt: { gt: new Date(now.getTime() - RECORD_INTERVAL_MS) },
        detail: { path: ["tokenId"], equals: refused.tokenId },
      },
      select: { id: true },
    });
    if (recent) return false;
    await writeAuditLog({
      actorType: "SYSTEM",
      action: REFUSED_API_TOKEN_ACTION,
      severity: "WARNING",
      // The customer the token was issued for: its auditors are the ones who withdrew it.
      teamId: refused.teamId,
      detail: {
        tokenId: refused.tokenId,
        tokenName: refused.name,
        tokenPrefix: refused.tokenPrefix,
        tokenSuffix: refused.tokenSuffix,
        username: refused.ownerUsername,
        refusal: refused.reason,
        ip,
      },
    }, tx);
    return true;
  });
}

/** Records the refusal in the background; returns at once. */
export function noteRefusedApiToken(refused: RefusedApiToken, ip: string | null): void {
  const now = Date.now();
  const last = recentlyRecorded.get(refused.tokenId);
  if (last !== undefined && now - last < RECORD_INTERVAL_MS) return;
  if (recentlyRecorded.size >= RECENT_LIMIT) {
    for (const [tokenId, at] of recentlyRecorded) if (now - at >= RECORD_INTERVAL_MS) recentlyRecorded.delete(tokenId);
    if (recentlyRecorded.size >= RECENT_LIMIT) recentlyRecorded.clear();
  }
  recentlyRecorded.set(refused.tokenId, now);
  void recordRefusedApiToken(refused, ip).catch((error: unknown) => {
    recentlyRecorded.delete(refused.tokenId);
    logger.warn("refused token record failed", { tokenId: refused.tokenId, error: error instanceof Error ? error.message : String(error) });
  });
}

/** Test hook: forget what this process recorded. */
export function forgetRecordedRefusalsForTests(): void {
  recentlyRecorded.clear();
}
