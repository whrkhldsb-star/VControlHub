import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * TR-043: VPS backup schedule tick worker.
 *
 * Polls every 60 seconds and dispatches due VPS backup schedules.
 * The tick worker only does lightweight DB writes; actual backup
 * execution is handled by the vps-backup-job-worker asynchronously.
 */

import { completeJob, pruneCompletedJobsByType } from "@/lib/job/service";
import { prisma } from "@/lib/db";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { dispatchDueVpsBackupSchedules } from "./vps-backup-schedule-service";
import { createLogger } from "@/lib/logging";
import { config } from "@/lib/config/env";

const TICK_INTERVAL_MS = 60_000; // 60 seconds
const WORKER_ID = `${config.app.hostname || "localhost"}:vps-backup-schedule:${process.pid}`;
const VPS_BACKUP_TICK_JOB_TYPE = "vps-backup-schedule.tick";
const VPS_BACKUP_TICK_KEEP_LATEST = 50;
const logger = createLogger("vps-backup-schedule-worker");

let interval: ReturnType<typeof setInterval> | null = null;
let running = false;

/**
 * Process a single tick: dispatch due VPS backup schedules.
 * Uses a PostgreSQL session advisory lock so multi-process ticks cannot
 * both observe "no RUNNING tick" and create overlapping dispatch work.
 */
export async function runVpsBackupScheduleTickOnce(): Promise<number> {
	const releaseLock = await acquireAdvisoryLock("vps-backup-schedule", "global-tick");
	try {
		// Prevent overlapping ticks (re-check under lock)
		const existing = await prisma.job.findFirst({
			where: {
				type: VPS_BACKUP_TICK_JOB_TYPE,
				status: "RUNNING",
				// Ignore expired leases so a crashed worker cannot block forever.
				OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { gt: new Date() } }],
			},
			select: { id: true },
		});

		if (existing) return 0;

		// Mark any expired RUNNING ticks as failed before creating a new one.
		await prisma.job.updateMany({
			where: {
				type: VPS_BACKUP_TICK_JOB_TYPE,
				status: "RUNNING",
				leaseExpiresAt: { lte: new Date() },
			},
			data: {
				status: "FAILED",
				errorMessage: apiCopy("apiCopy.stale.vps.backup.schedule.tick.lease.expired.8a209563"),
			},
		});

		// Create a transient tick job (payload is required by schema).
		// Mark attempts = maxAttempts = 1 so stale-lease recovery fails it terminally
		// instead of resetting an unhandled tick back to PENDING for 7 days.
		const now = new Date();
		const tickJob = await prisma.job.create({
			data: {
				type: VPS_BACKUP_TICK_JOB_TYPE,
				title: "VPS backup schedule tick",
				status: "RUNNING",
				workerId: WORKER_ID,
				attempts: 1,
				maxAttempts: 1,
				startedAt: now,
				payload: {},
				leaseExpiresAt: new Date(now.getTime() + 120_000),
			},
		});

		try {
			const dispatched = await dispatchDueVpsBackupSchedules();
			await completeJob(tickJob.id, WORKER_ID, { dispatched }, 1);
			try {
				await pruneCompletedJobsByType({
					type: VPS_BACKUP_TICK_JOB_TYPE,
					keepLatest: VPS_BACKUP_TICK_KEEP_LATEST,
				});
			} catch (pruneError) {
				logger.warn("Failed to prune vps-backup-schedule.tick jobs", {
					error: pruneError instanceof Error ? pruneError.message : String(pruneError),
				});
			}
			return dispatched;
		} catch (err) {
			const errMsg = err instanceof Error ? err.message : String(err);
			await prisma.job.update({
				where: { id: tickJob.id },
				data: { status: "FAILED", errorMessage: errMsg },
			});
			return 0;
		}
	} finally {
		await releaseLock();
	}
}

/**
 * Start the VPS backup schedule tick worker — polls every 60 seconds.
 */
export function startVpsBackupScheduleWorker(): ReturnType<typeof setInterval> {
	if (interval) return interval;

	interval = setInterval(async () => {
		if (running) return;
		running = true;
		try {
			await runVpsBackupScheduleTickOnce();
		} catch (error) {
			// Keep the worker alive, but never swallow silently: a recurring
			// failure here (e.g. the advisory-lock DB call or dispatch throwing
			// before the inner try) would otherwise be completely invisible.
			logger.error("VPS backup schedule tick failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			running = false;
		}
	}, TICK_INTERVAL_MS);

	return interval;
}

/** Stop the VPS backup schedule tick worker (for tests / graceful shutdown) */
export function stopVpsBackupScheduleForTests(): void {
	if (interval) {
		clearInterval(interval);
		interval = null;
	}
	running = false;
}
