import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { UploadOutcomeUnknownError, ConflictError } from "@/lib/errors";
import { runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { t } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { withUploadBudget } from "./upload-limits";

export const FINALIZATION_LEASE_MS = 120_000;
export const FINALIZATION_HEARTBEAT_MS = 15_000;
export const UPLOAD_REVIEW_MESSAGE = "Upload result is unconfirmed. Inspect the target and retained upload data before uploading again.";

export type FinalizationLease = Awaited<ReturnType<typeof beginUploadFinalization>>;
export async function beginUploadFinalization(sessionId: string, userId: string, teamId: string | null = null) {
  const token = randomUUID();
  const claimed = await withUploadBudget(teamId, 0, db => db.mediaUploadSession.updateMany({
    where: { id: sessionId, userId, teamId, teamBound: true, status: { in: ["PENDING", "UPLOADING"] }, expiresAt: { gt: new Date() } },
    data: { status: "FINALIZING", finalizationToken: token, finalizationLeaseUntil: new Date(Date.now() + FINALIZATION_LEASE_MS), recoveryRequired: false },
  }));
  if (claimed.count !== 1) throw new ConflictError(t("backend.storage.uploadSessionNotActive"));
  let stopped = false;
  let lost = false;
  let writing = false;
  let deadline = Date.now() + FINALIZATION_LEASE_MS;
  const fence = { id: sessionId, userId, status: "FINALIZING" as const, finalizationToken: token };
  async function assertActive() {
    if (stopped || lost || Date.now() >= deadline) { lost = true; throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown")); }
    const started = Date.now();
    const changed = await prisma.$executeRaw`
      UPDATE media_upload_sessions
      SET "finalizationLeaseUntil" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '120 seconds', "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE id = ${sessionId} AND "userId" = ${userId} AND status = 'FINALIZING'
        AND "finalizationToken" = ${token} AND "finalizationLeaseUntil" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
    if (changed !== 1 || stopped || lost || Date.now() >= started + FINALIZATION_LEASE_MS) {
      lost = true; throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
    }
    deadline = started + FINALIZATION_LEASE_MS;
  }
  // Renew in the background between the caller's own checks. A failed, refused or overdue renewal makes the outcome
  // unknown: the next check throws, and a failure is recorded for review.
  const renewals = Promise.withResolvers<void>();
  void runWithLeaseHeartbeat({
    jobId: sessionId,
    leaseMs: FINALIZATION_LEASE_MS,
    intervalMs: FINALIZATION_HEARTBEAT_MS,
    leaseExpiresAt: new Date(deadline),
    heartbeat: assertActive,
    onHeartbeatFailure: () => { lost = true; },
    run: () => renewals.promise,
  }).catch(() => { lost = true; });
  return {
    token,
    assertActive,
    async beforeWrite(metadata: Prisma.InputJsonValue) {
      await assertActive();
      const current = await prisma.mediaUploadSession.findFirst({ where: fence, select: { recoveryMetadata: true } });
      const prior = current?.recoveryMetadata;
      const refs = prior && typeof prior === "object" && !Array.isArray(prior) && prior.chunkVersions;
      const journal = refs && typeof metadata === "object" && !Array.isArray(metadata)
        ? { ...metadata, chunkVersions: refs } : metadata;
      const changed = await prisma.mediaUploadSession.updateMany({
        where: { ...fence, finalizationLeaseUntil: { gt: new Date() } },
        data: { recoveryMetadata: journal },
      });
      if (changed.count !== 1) { lost = true; throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown")); }
      await assertActive();
      writing = true;
    },
    /**
     * The write was refused by the local filesystem before it changed the target (name too long, no space,
     * no permission): nothing may have landed, so the upload is a plain failure to retry, not one to review.
     */
    writeRefused() { if (!lost) writing = false; },
    async resumeBeforePublication() {
      if (writing || lost || stopped) return false;
      const reset = await prisma.mediaUploadSession.updateMany({ where: { ...fence, finalizationLeaseUntil: { gt: new Date() } },
        data: { status: "UPLOADING", finalizationToken: null, finalizationLeaseUntil: null, errorMessage: null } });
      return reset.count === 1;
    },
    async fail() {
      // Once a write was attempted, even a transport error may hide success.
      // Retain recovery material and do not silently encourage a second write.
      const review = writing || lost;
      const changed = await prisma.mediaUploadSession.updateMany({
        where: fence,
        data: { status: "FAILED", recoveryRequired: review, errorMessage: review ? UPLOAD_REVIEW_MESSAGE : "Upload interrupted before target write; select the source file to retry." },
      });
      return { review, changed: changed.count === 1 };
    },
    stop() { stopped = true; renewals.resolve(); },
  };
}

export async function recordFinalizationFailure(lease: FinalizationLease) {
  try { return await lease.fail(); }
  catch (error) { logError("upload:failure-status-update-failed", error); return { review: true, changed: false }; }
}
