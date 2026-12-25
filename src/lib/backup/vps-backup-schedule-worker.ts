import { config } from "@/lib/config/env";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { defineSweep } from "@/lib/job/runner";
import { resumeVpsBackupRemovals } from "./vps-backup-retention";
import { dispatchDueVpsBackupSchedules } from "./vps-backup-schedule-service";

const worker = defineSweep({
  type: "vps-backup-schedule.tick",
  title: "VPS backup schedule tick",
  workerId: `${config.app.hostname || "localhost"}:vps-backup-schedule:${process.pid}`,
  lockNamespace: "vps-backup-schedule",
  intervalMs: 60_000,
  delayFirstTick: true,
  leaseMs: 120_000,
  keepLatest: 50,
  expiredMessage: () => encodeStructuredMessage({ code: "apiCopy.stale.vps.backup.schedule.tick.lease.expired.8a209563" }),
  async run({ signal }) {
    const dispatched = await dispatchDueVpsBackupSchedules(signal);
    await resumeVpsBackupRemovals(signal);
    return { dispatched };
  },
});

export async function runVpsBackupScheduleTickOnce(): Promise<number> {
  return (await worker.runOnce())?.dispatched ?? 0;
}

export const startVpsBackupScheduleWorker = worker.start;
export const stopVpsBackupScheduleForTests = worker.stop;
