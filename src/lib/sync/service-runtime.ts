/**
 * Sync service — execution layer.
 *
 * Orchestrates an `executeSyncJob` call: fetches the job, builds SSH
 * transports, runs rsync (or tar fallback when rsync is missing),
 * parses the output, and writes the result to `syncLog` + `syncJob`.
 *
 * Pure command building lives in `./service-commands`, the run's one-time
 * target key in `./one-time-key`, credential decryption in
 * `./service-credentials`, prisma CRUD in `./service-crud`. Which of the two
 * ways the source logs in to the target ("credential" or "one-time-key") is
 * chosen per target server, see `./target-auth`.
 */

import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadExecutionActor } from "@/lib/auth/execution-actor";
import { PERMISSIONS } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { formatBytes } from "@/lib/format/bytes";
import { t } from "@/lib/i18n/service-translations";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { logError } from "@/lib/logging";
import { publishOperationTasksUpdated } from "@/lib/notification/operation-task-events";
import {
	effectiveDeleteOrphans,
	formatBidirectionalResult,
	isBidirectionalSyncType,
	mergeSyncStats,
	rsyncFlagsForJob,
	type OneWaySyncStats,
} from "./bidirectional";
import { SYNC_CANCELLED_RESULT, SYNC_CANCEL_POLL_MS, SYNC_CANCEL_REQUESTED, SyncCancelledError } from "./cancel";
import { cleanupEndpoint, encodeSyncRun, type SyncRunReceipt } from "./run-receipt";
import { authorizeLeg, endpointIdentity, mirrorBinding, type MirrorConsent } from "./runtime-preflight";
import { CLEANUP_PREFIX, STALE_SYNC_RUNNING_MS } from "./runtime-recovery";
import { runOneWayRsync } from "./runtime-transfer";
import { assertExistingSyncJobReach, getSyncJob, getSyncJobForExecution } from "./service-crud";
import { resolveSyncTargetAuth, SYNC_TARGET_AUTH_SETTING } from "./target-auth";

export { assertSyncRemoteSucceeded, parseRsyncOutput } from "./remote-result";
export { previewMirrorRun } from "./runtime-preflight";
export { reclaimStaleRunningSyncJobs } from "./runtime-recovery";

const SYNC_HEARTBEAT_MS = 5 * 60 * 1000;

/** Another process reclaimed the job, or it is no longer RUNNING under this run. */
class SyncRunLostError extends LeaseLostError {
	constructor(jobId: string) {
		super(jobId);
		this.message = "Sync run no longer owns this job";
	}
}

/** Runs of this process, to stop one at once instead of at its next look at the job row. */
const activeSyncCancels = new Map<string, AbortController>();

export type ExecuteSyncJobResult = {
	ok: boolean;
	status: "IDLE" | "ERROR" | "RUNNING";
	lastSyncResult: string | null;
	errorMessage?: string;
};

/**
 * Run a sync job once. Always persists COMPLETED/FAILED on SyncLog and
 * IDLE/ERROR on SyncJob. Returns a structured result so HTTP callers can
 * surface failures instead of always returning success:true after a
 * swallowed catch.
 */
export async function claimSyncJob(
	jobId: string,
	options?: {
		mirrorConsent?: MirrorConsent;
		onClaimed?: () => void | Promise<void>;
		expectedOccurrence?: { updatedAt: Date; schedule: string | null; lastSyncAt: Date | null };
		/** Who runs it now (a manual run); a scheduled run acts as the job's creator. */
		actor?: SessionPayload;
	},
) {
	const job = await getSyncJobForExecution(jobId);
	if (!job) throw new Error("Sync job not found");

	// A platform administrator viewing all customers runs a customer's job inside that customer:
	// both servers must still belong to it (a server moved to another customer is refused).
	const manualActor = options?.actor && job.teamId && seesAllCustomers(options.actor)
		? { ...options.actor, currentTeamId: job.teamId }
		: options?.actor;

	const runId = randomUUID();
	const endpointsAtClaim = endpointIdentity(job);
	const leaseId = `${runId}~${endpointsAtClaim}`;
	const receipt: SyncRunReceipt = {
		scope: { sourceServerId: job.sourceServerId, sourcePath: job.sourcePath, targetServerId: job.targetServerId, targetPath: job.targetPath },
		cleanup: [cleanupEndpoint(job.sourceServer), cleanupEndpoint(job.targetServer)],
	};
	const owner = { id: jobId, status: "RUNNING" as const, activeRunId: leaseId };
	await prisma.$transaction(async (tx) => {
		const destinations = isBidirectionalSyncType(job.syncType)
			? [...new Set([job.sourceServerId, job.targetServerId])].sort() : [job.targetServerId];
		for (const id of destinations) await lockForTransaction(tx, "sync-destination", id);
		const busy = await tx.syncJob.findFirst({
			where: { status: "RUNNING", OR: [
				{ targetServerId: { in: destinations } },
				{ sourceServerId: { in: destinations }, syncType: { equals: "BIDIRECTIONAL", mode: "insensitive" } },
			] },
			select: { id: true },
		});
		if (busy) throw new Error("Sync destination is already in use");
		const claimed = await tx.syncJob.updateMany({
			where: { id: jobId, updatedAt: job.updatedAt, ...options?.expectedOccurrence, status: { in: ["IDLE", "ERROR"] } },
			data: { status: "RUNNING", activeRunId: leaseId },
		});
		if (!claimed.count) throw new Error("Sync job is already running or paused");
		await tx.syncLog.create({ data: { id: leaseId, syncJobId: jobId, status: "RUNNING", errorMessage: encodeSyncRun(receipt) } });
	});
	const emitSyncInvalidation = () => {
		publishOperationTasksUpdated({
			source: "sync",
			teamId: job.teamId ?? null,
			ownerUserId: job.createdBy ?? null,
			sourceServerId: job.sourceServerId,
			targetServerId: job.targetServerId,
			sourcePath: job.sourcePath,
			targetPath: job.targetPath,
		});
	};
	emitSyncInvalidation();
	return { runId: leaseId, execute: () => executeClaimedSyncJob({ job, jobId, runId, owner, receipt, manualActor, mirrorConsent: options?.mirrorConsent, emitSyncInvalidation, onClaimed: options?.onClaimed }) };
}

async function executeClaimedSyncJob({ job, jobId, runId, owner, receipt, manualActor, mirrorConsent, emitSyncInvalidation, onClaimed }: {
	mirrorConsent?: MirrorConsent;
	job: NonNullable<Awaited<ReturnType<typeof getSyncJobForExecution>>>; jobId: string; runId: string;
	owner: { id: string; status: "RUNNING"; activeRunId: string }; receipt: SyncRunReceipt; manualActor?: SessionPayload;
	emitSyncInvalidation: () => void; onClaimed?: () => void | Promise<void>;
}): Promise<ExecuteSyncJobResult> {
	const leaseId = owner.activeRunId;

	let cleanupPending = false;
	const onCleanupPending = () => { cleanupPending = true; };
	const finish = async (status: "IDLE" | "ERROR", lastSyncResult: string, log: Prisma.SyncLogUpdateInput, lastSyncAt?: Date) => {
		const updated = await prisma.$transaction(async (tx) => {
			const changed = await tx.syncJob.updateMany({
				where: owner,
				data: cleanupPending
					? { status: "RUNNING", activeRunId: CLEANUP_PREFIX + leaseId, lastSyncResult: "Cleanup pending", lastSyncAt }
					: { status, activeRunId: null, lastSyncResult: status === "ERROR" ? "Failed" : lastSyncResult, lastSyncAt },
			});
			if (!changed.count) return false;
			await tx.syncLog.update({ where: { id: leaseId }, data: { ...log, ...(cleanupPending && { status: "RUNNING", completedAt: null }), errorMessage: encodeSyncRun({
				scope: receipt.scope, cleanup: cleanupPending ? receipt.cleanup : undefined,
				result: lastSyncResult, error: typeof log.errorMessage === "string" ? log.errorMessage : undefined,
			}) } });
			return true;
		});
		if (updated) emitSyncInvalidation();
		return updated;
	};
	const controller = new AbortController();
	// A person's request to stop. Kept apart from `controller`, which ends everything when the run
	// lost its job: a cancelled run still removes its keys and leases from both servers.
	const cancel = new AbortController();
	activeSyncCancels.set(jobId, cancel);
	// The lease is the job row's `updatedAt`, which recovery reclaims once it is older than STALE_SYNC_RUNNING_MS.
	const renew = async () => {
		if (!(await prisma.syncJob.updateMany({ where: owner, data: { updatedAt: new Date() } })).count) throw new SyncRunLostError(jobId);
	};
	// Checked by the transfer before each step it cannot take back.
	const refresh = async () => {
		controller.signal.throwIfAborted();
		cancel.signal.throwIfAborted();
		await renew();
	};
	// A lost, failed or expired renewal ends the run unless a person already asked it to stop.
	const runDone = Promise.withResolvers<void>();
	const heartbeat = runWithLeaseHeartbeat({
		jobId,
		leaseMs: STALE_SYNC_RUNNING_MS,
		intervalMs: SYNC_HEARTBEAT_MS,
		heartbeat: renew,
		onHeartbeatFailure: (error) => { if (!cancel.signal.aborted) controller.abort(error); },
		run: () => runDone.promise,
	}).catch((error: unknown) => { if (!cancel.signal.aborted && !controller.signal.aborted) controller.abort(error); });
	// The request may have reached another process: it leaves a mark on the job row.
	const cancelPoll = setInterval(() => {
		void prisma.syncJob.findFirst({ where: owner, select: { lastSyncResult: true } }).then(row => {
			if (row?.lastSyncResult === SYNC_CANCEL_REQUESTED) cancel.abort(new SyncCancelledError());
		}).catch(() => undefined);
	}, SYNC_CANCEL_POLL_MS);
	cancelPoll.unref?.();
	const startTime = Date.now();

	try {
		// The CAS above made this runner the sole RUNNING owner, and the
		// scheduler's findMany only selects IDLE/ERROR rows — so a caller's
		// cross-process mutual-exclusion lock is now redundant and must not pin a
		// scarce advisory-lock connection for the full (possibly hours-long) rsync.
		if (onClaimed) await onClaimed();
		// Authorised when created is not authorised now: the runner (or the
		// creator, for a scheduled run) must still reach both enabled servers.
		const actor = manualActor ?? await loadExecutionActor(job.createdBy, job.teamId);
		const bidirectional = isBidirectionalSyncType(job.syncType);
		const deleteOrphans = effectiveDeleteOrphans(job.syncType, job.deleteOrphans);
		const forwardPaths = await authorizeLeg(job, actor, false, controller.signal);
		const flags = rsyncFlagsForJob({
			syncType: job.syncType,
			deleteOrphans: job.deleteOrphans,
			compress: job.compress,
		});

		// Each leg's login follows the server it writes to; the platform default is
		// read once, and only when one of them follows it.
		let platformDefault: Promise<string> | null = null;
		const readPlatformDefault = () =>
			(platformDefault ??= import("@/lib/settings/service").then(({ getSetting }) => getSetting(SYNC_TARGET_AUTH_SETTING)));

		// Forward: source → target
		const forward = await runOneWayRsync({
			mirrorBinding: mirrorBinding(job), mirrorConsent,
			jobId: runId,
			checkOwnership: refresh,
			onCleanupPending,
			signal: controller.signal,
			cancelSignal: cancel.signal,
			...forwardPaths,
			leg: "fwd",
			auth: await resolveSyncTargetAuth(job.targetServer, readPlatformDefault),
			sourceServer: job.sourceServer,
			targetServer: job.targetServer,
			flags,
			deleteOrphans,
			allowTarFallback: !bidirectional,
			// Bidirectional legs never delete, and the reverse leg fills a newly
			// created side; one-way jobs must point at a real source.
			createMissingSource: bidirectional,
		});

		let reverse: { stats: OneWaySyncStats } | null = null;
		let reverseError: string | null = null;
		if (bidirectional) {
			// Reverse: target → source (newer-wins via --update).
			// Bidirectional is not transactional — if reverse fails after forward,
			// record PARTIAL so operators see "forward done, reverse failed".
			try {
				const current = await getSyncJobForExecution(jobId);
				if (!current || current.teamId !== job.teamId || current.createdBy !== job.createdBy ||
					current.syncType !== job.syncType || current.sourcePath !== job.sourcePath || current.targetPath !== job.targetPath ||
					endpointIdentity(current) !== endpointIdentity(job)) {
					throw new ForbiddenError(t("backend.command.connectionChanged"));
				}
				const account = await loadExecutionActor(manualActor?.userId ?? job.createdBy, job.teamId);
				let live = account;
				if (account && manualActor) {
					// A limited token must not acquire all the live account's permissions on the return leg.
					const manual = manualActor;
					live = { ...account, permissions: PERMISSIONS.filter(p => sessionHasPermission(account, p) && sessionHasPermission(manual, p)),
						roles: account.roles.filter(role => manual.roles.includes(role)) };
				}
				const paths = await authorizeLeg(current, live, true, controller.signal);
				if (paths.sourcePath !== forwardPaths.sourcePath || paths.targetPath !== forwardPaths.targetPath) {
					throw new ForbiddenError(t("backend.command.connectionChanged"));
				}
				reverse = await runOneWayRsync({
					jobId: runId,
					checkOwnership: refresh,
					onCleanupPending,
					signal: controller.signal,
					cancelSignal: cancel.signal,
					confined: paths.confined,
					sourceConnection: paths.targetConnection,
					targetConnection: paths.sourceConnection,
					leg: "rev",
					auth: await resolveSyncTargetAuth(current.sourceServer, readPlatformDefault),
					sourceServer: current.targetServer,
					targetServer: current.sourceServer,
					sourcePath: paths.targetPath,
					targetPath: paths.sourcePath,
					flags,
					deleteOrphans: false,
					allowTarFallback: false,
					createMissingSource: true,
				});
			} catch (revErr) {
				// Cancelled, not failed: the run is recorded as cancelled below.
				if (cancel.signal.aborted) throw revErr;
				reverseError = revErr instanceof Error ? revErr.message : String(revErr);
			}
		}

		const duration = Date.now() - startTime;
		const merged = mergeSyncStats(forward.stats, reverse?.stats);
		let lastSyncResult: string;
		let logStatus: "COMPLETED" | "FAILED" = "COMPLETED";
		if (reverseError) {
			logStatus = "FAILED";
			// Keep the shape parseSyncResultMessage expects: "(<n> files, <size>,
			// <secs>s)" — the report panel renders the parsed leg counts, and a
			// partial run that parsed as "0 files" contradicted this very message.
			lastSyncResult =
				`Partial: forward completed (${forward.stats.transferredFiles} files, ${formatBytes(forward.stats.totalSize)}, ${Math.round(duration / 1000)}s); ` +
				`reverse failed: ${reverseError.slice(0, 180)}. Bidirectional sync is not transactional.`;
		} else if (reverse) {
			lastSyncResult = formatBidirectionalResult({
				forward: forward.stats,
				reverse: reverse.stats,
				durationMs: duration,
			});
		} else {
			lastSyncResult = `Success: ${forward.stats.transferredFiles} files, ${formatBytes(forward.stats.totalSize)}, ${Math.round(duration / 1000)}s`;
		}

		const finished = await finish(reverseError ? "ERROR" : "IDLE", lastSyncResult, {
			status: logStatus,
			filesScanned: merged.totalFiles,
			filesTransferred: merged.transferredFiles,
			bytesTransferred: String(merged.totalSize),
			durationMs: duration,
			completedAt: new Date(),
			...(reverseError ? { errorMessage: reverseError.slice(0, 2000) } : {}),
		}, new Date());
		if (!finished) throw new Error("Sync run no longer owns this job");

		return {
			ok: !reverseError,
			status: reverseError ? "ERROR" : "IDLE",
			lastSyncResult,
		};
	} catch (error) {
		const duration = Date.now() - startTime;
		if (cancel.signal.aborted && !controller.signal.aborted) {
			// Stopped on request. The job is idle again, not in error: nothing went wrong. What was copied before
			// the stop stays where it is, as after any interrupted rsync, and the next run continues from there.
			await finish("IDLE", SYNC_CANCELLED_RESULT, {
				status: "FAILED", errorMessage: SYNC_CANCELLED_RESULT, durationMs: duration, completedAt: new Date(),
			});
			return { ok: false, status: "IDLE", lastSyncResult: SYNC_CANCELLED_RESULT };
		}
		const errMsg = error instanceof Error ? error.message : String(error);
		const lastSyncResult = `Failed: ${errMsg.slice(0, 200)}`;

		await finish("ERROR", lastSyncResult, {
			status: "FAILED", errorMessage: errMsg.slice(0, 2000), durationMs: duration, completedAt: new Date(),
		});

		logError(`[SyncService] Job ${jobId} failed:`, error);
		return {
			ok: false,
			status: "ERROR",
			lastSyncResult,
			errorMessage: errMsg.slice(0, 2000),
		};
	} finally {
		runDone.resolve();
		await heartbeat;
		clearInterval(cancelPoll);
		if (activeSyncCancels.get(jobId) === cancel) activeSyncCancels.delete(jobId);
	}
}

/**
 * Ask the run of a job to stop. Needs the rights running it takes.
 * Returns once the request is recorded: the runner stops the transfer, removes
 * what it left on both servers and sets the job idle, a few seconds later.
 */
export async function requestSyncJobCancel(id: string, session?: Parameters<typeof getSyncJob>[1]) {
	const job = await getSyncJob(id, session, true);
	if (!job) throw new NotFoundError(t("backend.sync.syncJobNotFound"));
	await assertExistingSyncJobReach(job, session);
	// A run that is only removing its leftovers is past the point of stopping.
	if (job.status !== "RUNNING" || !job.activeRunId || job.activeRunId.startsWith(CLEANUP_PREFIX)) {
		throw new ValidationError(t("backend.storageHardening.sync.notRunning"));
	}
	const marked = await prisma.syncJob.updateMany({
		where: { id, status: "RUNNING", activeRunId: job.activeRunId },
		data: { lastSyncResult: SYNC_CANCEL_REQUESTED },
	});
	if (!marked.count) throw new ValidationError(t("backend.storageHardening.sync.notRunning"));
	activeSyncCancels.get(id)?.abort(new SyncCancelledError());
	return { id, runId: job.activeRunId };
}

export async function executeSyncJob(...args: Parameters<typeof claimSyncJob>): Promise<ExecuteSyncJobResult> {
	return (await claimSyncJob(...args)).execute();
}
