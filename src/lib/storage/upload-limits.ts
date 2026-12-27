import { statfs } from "node:fs/promises";
import type { Prisma } from "@prisma/client";

import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { readPersistedRuntimeSettingNumberStrict } from "@/lib/settings/runtime";
import { getRuntimeSettingFallback } from "@/lib/settings/runtime-values";
import { MediaUploadError } from "./upload-types";

/** Finalization keeps an existing reservation beyond its session TTL. Serialize the
 * handoff with admission so an expiring upload cannot be missed between snapshots. */
export async function withUploadBudget<T>(
  teamId: string | null,
  additionalBytes: number,
  write: (db: Pick<Prisma.TransactionClient, "mediaUploadSession">) => Promise<T>,
): Promise<T> {
  const limit = config.storage.maxActiveUploadBytesPerTeam;
  if (!teamId || !limit) return write(prisma);
  return prisma.$transaction(async tx => {
    await lockForTransaction(tx, "customer-upload-budget", teamId);
    if (additionalBytes > 0) {
      const usage = await tx.mediaUploadSession.aggregate({
        where: {
          teamId, teamBound: true,
          OR: [
            { status: { in: ["PENDING", "UPLOADING"] }, expiresAt: { gt: new Date() } },
            { status: "FINALIZING" },
          ],
        },
        _sum: { totalSize: true },
      });
      if ((usage._sum.totalSize ?? BigInt(0)) + BigInt(additionalBytes) > limit) {
        throw new MediaUploadError("upload_budget_exceeded", t("backend.storage.uploadBudgetExceeded"));
      }
    }
    return write(tx);
  });
}

/**
 * The storage upload limit read from the database at the moment of admission. The
 * places that actually accept or assemble an upload use this, so a lowered
 * limit applies even in a process whose cache is still cold; a database error
 * fails the upload rather than falling back to a larger env/default limit.
 */
export async function readStorageUploadMaxBytes(): Promise<number> {
  const persisted = await readPersistedRuntimeSettingNumberStrict("storage.uploadMaxBytes");
  return persisted ?? getRuntimeSettingFallback("storage.uploadMaxBytes");
}

/** Kept free on the upload temp volume after admitting an upload. */
export const UPLOAD_DISK_RESERVE_BYTES = 512 * 1024 * 1024;

/**
 * Free bytes a new upload of `totalSize` needs on the temp volume: its chunks
 * plus the assembled file (both live there until finalize) plus a reserve so
 * an upload cannot fill the disk the database and logs share.
 */
export function requiredUploadHeadroom(totalSize: number): number {
  return totalSize * 2 + UPLOAD_DISK_RESERVE_BYTES;
}

/** Returns the free bytes on `dir`'s volume, or null when it cannot be read. */
export async function freeBytesOn(dir: string): Promise<number | null> {
  try {
    const stats = await statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}
