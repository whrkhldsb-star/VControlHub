import type { Prisma } from "@prisma/client";
import { acquireMonitoredAdvisoryLock, lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { lockDownloadClaim, updateClaimedDownload, type DownloadClaim } from "./claim";

const namespace = "customer-download-bandwidth";

/** The worker defers admission without spending a retry or reporting a failed transfer. */
export class DownloadBandwidthBusy extends Error {}

/** A detached curl outlives its job. A paused aria2 gid can resume without a new claim.
 * Both still own their share. An older unlimited task conservatively occupies the whole budget. */
async function availableSpeed(
  db: Pick<Prisma.TransactionClient, "$queryRaw">, teamId: string, taskId: string, limit: number, requested?: number | null,
) {
  const [row] = await db.$queryRaw<[{ reserved: bigint }]>`
    SELECT coalesce(sum(CASE WHEN "maxSpeedKb" > 0 THEN "maxSpeedKb" ELSE ${limit}::int END), 0) AS reserved
    FROM download_tasks WHERE "teamId" = ${teamId} AND id <> ${taskId}
      AND (status = 'RUNNING' OR (status = 'PENDING' AND "aria2Gid" IS NOT NULL))
  `;
  return Math.min(requested || limit, limit - Number(row.reserved));
}

type Start = {
  where: Prisma.DownloadTaskWhereInput & { id: string };
  data: Prisma.DownloadTaskUpdateManyMutationInput;
};

/** Reserve the effective KiB/s in the very update that wins the right to start the downloader. */
export async function startDownload(
  claim: DownloadClaim | undefined, signal: AbortSignal | undefined, requested: number | null | undefined, args: Start,
) {
  const limit = config.storage.maxDownloadKibPerSecondPerTeam;
  if (!limit) {
    const result = await updateClaimedDownload(claim, signal, args);
    return { ...result, maxSpeedKb: requested };
  }
  signal?.throwIfAborted();
  return prisma.$transaction(async tx => {
    const id = args.where.id;
    const task = await tx.downloadTask.findUnique({
      where: { id }, select: { teamId: true, status: true, aria2Gid: true, maxSpeedKb: true },
    });
    if (!task) return { count: 0, maxSpeedKb: requested };
    const { teamId } = task;
    const starting = task.status === "PENDING" && !task.aria2Gid;
    let maxSpeedKb = task.maxSpeedKb;
    if (teamId && starting) {
      await lockForTransaction(tx, namespace, teamId);
      maxSpeedKb = await availableSpeed(tx, teamId, id, limit, task.maxSpeedKb ?? requested);
      if (maxSpeedKb <= 0) throw new DownloadBandwidthBusy();
    }
    await lockDownloadClaim(tx, claim);
    signal?.throwIfAborted();
    const result = await tx.downloadTask.updateMany({
      where: { AND: [args.where, { teamId, status: task.status, aria2Gid: task.aria2Gid, ...(claim && { jobId: claim.id }) }] },
      data: { ...args.data, ...(starting && { maxSpeedKb }) },
    });
    return { ...result, maxSpeedKb };
  });
}

/** An increase reserves before the daemon can use it. A decrease frees capacity only
 * after acknowledgement. If the RPC outcome is unknown, keep the larger reservation. */
export async function changeRelaySpeed(
  task: { id: string; teamId: string | null; aria2Gid: string | null },
  requested: number,
  apply: (speed: number) => Promise<void>,
) {
  const { id, teamId, aria2Gid } = task;
  const where: Prisma.DownloadTaskWhereInput = { id, teamId, aria2Gid, status: { in: ["PENDING", "RUNNING"] } };
  const save = async (maxSpeedKb: number, db: Pick<Prisma.TransactionClient, "downloadTask"> = prisma) =>
    (await db.downloadTask.updateMany({ where, data: { maxSpeedKb } })).count > 0;
  const limit = config.storage.maxDownloadKibPerSecondPerTeam;
  if (!teamId || !limit) {
    await apply(requested);
    return save(requested);
  }
  // Serialize RPCs to this gid, but keep the customer lock only for the short
  // database reservation. Other starts must not time out waiting for aria2.
  const lock = await acquireMonitoredAdvisoryLock("relay-speed-change", id);
  try {
    const reservation = await prisma.$transaction(async tx => {
      await lockForTransaction(tx, namespace, teamId);
      const current = await tx.downloadTask.findFirst({ where, select: { maxSpeedKb: true } });
      if (!current) return null;
      const speed = await availableSpeed(tx, teamId, id, limit, requested);
      if (speed <= 0) throw new DownloadBandwidthBusy();
      const increasing = speed > (current.maxSpeedKb || limit);
      if (increasing && !await save(speed, tx)) return null;
      return { speed, increasing };
    });
    if (!reservation) return false;
    await lock.assertHeld();
    await apply(reservation.speed);
    await lock.assertHeld();
    return reservation.increasing || await save(reservation.speed);
  } finally {
    await lock.release();
  }
}
