import { prisma } from "@/lib/db";
import { UPLOAD_REVIEW_MESSAGE } from "@/lib/storage/upload-lease";

export {
  FINALIZATION_HEARTBEAT_MS,
  FINALIZATION_LEASE_MS,
  beginUploadFinalization,
  recordFinalizationFailure,
  type FinalizationLease,
} from "@/lib/storage/upload-lease";
export { UPLOAD_REVIEW_MESSAGE };

/** Recover only fenced uploads. Never replay a remote write or remove its bytes. */
export async function recoverInterruptedFinalizations(): Promise<number> {
  return prisma.$executeRaw`
    UPDATE media_upload_sessions
    SET status = 'FAILED', "recoveryRequired" = true,
        "errorMessage" = ${UPLOAD_REVIEW_MESSAGE}, "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE status = 'FINALIZING' AND "finalizationToken" IS NOT NULL
      AND "finalizationLeaseUntil" < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
}
