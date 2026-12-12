import { apiCopy } from "@/lib/i18n/api-copy";
import { restoreServiceUnits, verifyBackupPayload } from "../../../scripts/lib/backup-common.mjs";
/**
 * Backup service — execution / orchestration layer.
 *
 * `runBackupRecord` drives the actual backup: it calls CRUD + commands +
 * command-runner and updates the record's status / log as the work
 * progresses. Restore is offline only: `prepareOfflineRestore` verifies the
 * artifact and returns the runbook the restore scripts then enforce.
 *
 * `pruneOldBackupRecordsNow` runs the retention plan produced by
 * `pruneOldBackupRecords`, removes the underlying artifact (only for
 * portable paths under `BACKUP_DIR` / `<projectRoot>/backups`), and
 * removes the corresponding DB rows.
 *
 */
import { rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { shellQuote } from "@/lib/shell-quote";

import { currentDetailAttempt } from "@/lib/job/detail-query";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { claimIdleBackupForPruning, lockBackupArtifactReader } from "./artifact-reader-claim";
import { hasBackupContent, platformArtifactExtension } from "./artifact";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config/env";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { createLogger } from "@/lib/logging";
import type { SessionPayload } from "@/lib/auth/session";

import { backupCommandErrorMessage, runBackupCommand, type RunBackupCommandInput } from "./command-runner";
import { backupRunnerSpec } from "./platform-runner";
import {
	isBackupType,
	resolveBackupPath,
} from "./service-types";
import { buildBackupRestoreCommand, buildPortableBackupCommand } from "./service-commands";
import { IS_WINDOWS } from "@/lib/runtime/platform-paths";
import {
	type BackupJobClaim,
	backupArtifactKey,
	canCreatePlatformBackup,
	hasBackupArtifactReference,
	createBackupRecord,
	getBackupRecord,
	updateBackupRecordStatus,
} from "./service-crud";
import { DEFAULT_KEEP_LATEST_PER_TYPE, DEFAULT_RETENTION_DAYS, pruneOldBackupRecords } from "./service-policy";
import { uploadBackupToOffsite } from "./offsite-uploader";
import { t } from "@/lib/i18n/service-translations";

const offsiteUploadLogger = createLogger("backup-offsite-uploader");

async function calculateFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk);
	return hash.digest("hex");
}

/**
 * Platform dispatch for invoking the backup script: bash `deploy/backup.sh` on
 * POSIX, the current Node executable running `scripts/backup.mjs` on Windows.
 */
function buildBackupInvocation(extraArgs: string[]): Pick<RunBackupCommandInput, "file" | "args"> {
	const { file, script } = backupRunnerSpec();
	return { file, args: [script, ...extraArgs] };
}

/**
 * The backup file of a record, which has to be there. A file removed from the
 * backup directory by hand used to surface as a raw ENOENT: a 500 "restore
 * failed" in the page, with the reason only in the server log.
 */
async function statBackupArtifact(backupPath: string) {
	try {
		return await stat(backupPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new BusinessError(t("backend.backup.artifactMissing"));
		throw error;
	}
}

export async function runBackupRecord(input: { type: "DATABASE" | "FILES" | "FULL"; createdBy?: string | null; note?: string; projectRoot?: string; teamId?: string | null }) {
	const record = await createBackupRecord(input);
	return runExistingBackupRecord({ id: record.id, projectRoot: input.projectRoot, requestedBy: input.createdBy ?? undefined });
}

export async function runExistingBackupRecord(input: { id: string; claim?: BackupJobClaim; signal?: AbortSignal; projectRoot?: string; requestedBy?: string | null; session?: Pick<import("@/lib/auth/session").SessionPayload, "userId" | "roles" | "currentTeamId"> }) {
	const projectRoot = input.projectRoot || config.app.appDir || process.cwd();
	const record = await getBackupRecord(input.id, input.session);
	if (!record) throw new NotFoundError(t("backend.backup.recordNotFound"));
	if (!isBackupType(record.type)) throw new ValidationError(t("backend.backup.invalidType"));
	if (input.claim && record.jobId != null && record.jobId !== input.claim.id) throw new LeaseLostError(input.claim.id);
	const attempt = input.claim ? currentDetailAttempt(input.claim.id) : { jobId: record.jobId };
	// A queued create always needs its submitting user, including a retry by a different admin.
	input.signal?.throwIfAborted();
	const ownerId = input.requestedBy === undefined ? record.createdBy : input.requestedBy;
	const authorized = ownerId ? await canCreatePlatformBackup(ownerId) : input.requestedBy === undefined && !record.scheduleId;
	if (!authorized) {
		const reason = t("backend.execution.ownerInactive");
		await prisma.backupRecord.updateMany({
			where: { id: record.id, ...attempt, status: "PENDING", updatedAt: record.updatedAt },
			data: { status: "FAILED", errorMessage: reason, completedAt: new Date() },
		});
		throw new ForbiddenError(reason);
	}
	// CAS claim: only one worker can move PENDING → RUNNING.
	const claimed = await prisma.backupRecord.updateMany({
		where: { id: record.id, ...attempt, status: "PENDING", filePath: record.filePath, updatedAt: record.updatedAt },
		data: { status: "RUNNING", errorMessage: null },
	});
	if (claimed.count === 0) {
		const latest = await getBackupRecord(record.id);
		if (latest?.status === "RUNNING") {
			throw new ConflictError(t("backend.backup.backupIsAlreadyRunning"));
		}
		if (latest?.status === "COMPLETED") {
			if (!latest.offsiteKey) await logOffsiteUploadResult(record.id, projectRoot, input.signal);
			return latest;
		}
		throw new ConflictError(apiCopy("apiCopy.backup.cannot.start.from.status.366dbbfc", { v0: String(latest?.status ?? "unknown") }));
	}

	try {
		const outputPath = resolveBackupPath(projectRoot, record.filePath);
		const args = record.type === "FILES" ? ["--files", outputPath] : record.type === "FULL" ? ["--full", outputPath] : [outputPath];
		await runBackupCommand({
			...buildBackupInvocation(args),
			options: { cwd: projectRoot, signal: input.signal, env: { ...process.env, APP_DIR: projectRoot, ...(record.type === "FULL" ? { BACKUP_REQUIRE_COVERAGE: "1" } : {}) } },
		});
		const fileInfo = await stat(outputPath);
		if (!hasBackupContent(fileInfo.size)) {
			throw new BusinessError(
				apiCopy("apiCopy.backup.artifact.is.empty.or.too.small.bytes.treating.as.failed.f5213af8", { v0: String(fileInfo.size) }),
			);
		}
		const checksumSha256 = await calculateFileSha256(outputPath, input.signal);
		input.signal?.throwIfAborted();
		const updated = await updateBackupRecordStatus(record.id, {
			status: "COMPLETED",
			fileSize: fileInfo.size,
			completedAt: new Date(),
			errorMessage: null,
			checksumSha256,
		}, { filePath: record.filePath, claim: input.claim });
		// Keep the durable backup job alive until optional offsite delivery reaches
		// a terminal result. Local completion remains valid when offsite is disabled
		// or fails, and a reclaimed completed job retries records without offsiteKey.
		await logOffsiteUploadResult(record.id, projectRoot, input.signal);
		return updated;
	} catch (error) {
		if (error instanceof LeaseLostError) throw error;
		input.signal?.throwIfAborted();
		return updateBackupRecordStatus(record.id, { status: "FAILED", errorMessage: backupCommandErrorMessage(error).slice(0, 2000) }, { filePath: record.filePath, claim: input.claim });
	}
}

async function logOffsiteUploadResult(backupId: string, projectRoot: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
	try {
		const result = await uploadBackupToOffsite({ backupId, projectRoot, signal });
		if (result.ok === false) {
			offsiteUploadLogger.warn("offsite upload did not succeed (non-fatal)", {
				backupId,
				code: result.code,
				error: result.error,
			});
		} else if (result.skipped) {
			offsiteUploadLogger.info("offsite upload skipped", { backupId, reason: result.reason });
		} else {
			offsiteUploadLogger.info("offsite upload completed", {
				backupId,
				key: result.key,
				originalSize: result.originalSize,
				compressedSize: result.compressedSize,
				ratio: result.ratio,
			});
		}
	} catch (error) {
		offsiteUploadLogger.error("offsite upload threw (non-fatal)", {
			backupId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Backups are optional on older installations. Stop the timer before the
 * oneshot it triggers; restore scheduling via the timer, not a new backup run. */
export function offlineServiceCommands(prefix: string) {
	const { services, timer, backup } = restoreServiceUnits(prefix);
	const ifInstalled = (unit: string, action: string) =>
		`{ [ "$(systemctl show -p LoadState --value ${unit})" = not-found ] || sudo systemctl ${action} ${unit}; }`;
	// Keep the timer's previous runtime state in the operator's shell. A
	// disabled timer may be active; never change enablement during recovery.
	const stopTimer = `if systemctl is-active --quiet ${timer}; then vch_timer_was_active=1 && sudo systemctl stop ${timer}; else vch_timer_was_active=0; fi`;
	const resumeTimer = `{ [ "\${vch_timer_was_active:?run the stop and start steps in the same shell}" = 0 ] || sudo systemctl start ${timer}; }`;
	return {
		stopServices: [stopTimer, ifInstalled(backup, "stop"), `sudo systemctl stop ${services.join(" ")}`].join(" && "),
		startServices: `sudo systemctl start ${services.reverse().join(" ")} && ${resumeTimer}`,
	};
}

function restoreWithInstallationIdentity(command: string) {
	const { SERVICE_PREFIX, APP_USER, ENV_FILE } = process.env;
	if (IS_WINDOWS) {
		const parts = [
			APP_USER && `$env:APP_USER='${APP_USER.replaceAll("'", "''")}'`,
			ENV_FILE && `$env:ENV_FILE='${ENV_FILE.replaceAll("'", "''")}'`,
		].filter(Boolean);
		return parts.length ? `${parts.join("; ")}; ${command}` : command;
	}
	const settings = [
		SERVICE_PREFIX && `SERVICE_PREFIX=${shellQuote(SERVICE_PREFIX)}`,
		APP_USER && `APP_USER=${shellQuote(APP_USER)}`,
		ENV_FILE && `ENV_FILE=${shellQuote(ENV_FILE)}`,
	].filter(Boolean);
	return settings.length ? `(export ${settings.join(" ")} && ${command})` : command;
}

function buildComposeOfflineCommands(input: {
	type: "DATABASE" | "FILES" | "FULL";
	component: "database" | "files" | "all";
	backupPath: string;
	snapshotPath: string;
	snapshotType: "DATABASE" | "FILES" | "FULL";
	restoreSnapshot: boolean;
}) {
	const composeRun = "docker compose run --rm --no-deps -e RUN_MIGRATIONS_ON_START=false -e SEED_ON_START=false";
	const snapshotArgs = [
		"node", "scripts/backup.mjs",
		...(input.snapshotType === "FILES" ? ["--files"] : input.snapshotType === "FULL" ? ["--full"] : []),
		...(input.restoreSnapshot ? ["--restore-snapshot"] : []),
		`/app/backups/${input.snapshotPath}`,
	].map(shellQuote).join(" ");
	const restoreMode = input.type === "FULL" ? "full" : input.type === "FILES" ? "files" : "database";
	const restoreArgs = [
		"node", "scripts/restore.mjs", restoreMode, input.backupPath,
		...(input.type === "FULL" ? [input.component, "/app"] : input.type === "FILES" ? ["/app"] : []),
	].map(shellQuote).join(" ");
	return {
		stopServices: "docker compose stop app",
		safetySnapshot: `${composeRun} app ${snapshotArgs}`,
		restore: `${composeRun} -e CONFIRM_RESTORE=1 -e VCONTROLHUB_SERVICE_UNITS=none app ${restoreArgs}`,
		startServices: input.type === "FULL" && input.component !== "files"
			? "docker compose up -d --force-recreate app"
			: "docker compose up -d app",
	};
}

export type OfflineRestorePlan = {
	id: string;
	type: string;
	component: "database" | "files" | "all";
	filePath: string;
	checksumSha256: string;
	checksumVerifiedAt: string;
	commands: {
		/** null where the platform does not run under systemd (Windows). */
		stopServices: string | null;
		safetySnapshot: string;
		restore: string;
		startServices: string | null;
	};
};

/**
 * Restore is offline only. Web requests, workers, agent callbacks, schedules
 * and terminal sessions all write to the database and the file tree, and none
 * of them can be paused reliably from inside the running platform (a gate that
 * workers check before claiming is check-then-act: a worker that passed it can
 * still start after the restore began). So the app no longer restores: it
 * verifies the artifact and hands the operator the exact offline runbook. The
 * restore scripts check the prerequisite themselves — they refuse unless every
 * platform systemd unit is confirmed stopped and no other client is connected
 * to the database (the first statement of the import transaction, repeated
 * before the file phase). Those are point-in-time checks: the operator keeps
 * every instance stopped until the restore finished.
 */
export async function prepareOfflineRestore(input: {
	id: string;
	projectRoot?: string;
	component?: "database" | "files" | "all";
	session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
}): Promise<OfflineRestorePlan & { teamId: string | null }> {
	const record = await getBackupRecord(input.id, input.session);
	if (!record) {
		throw new NotFoundError(t("backend.backup.recordNotFound"));
	}
	if (record.status !== "COMPLETED") {
		throw new BusinessError(t("backend.backup.onlyCompletedCanRestore"));
	}
	if (!isBackupType(record.type)) throw new ValidationError(t("backend.backup.invalidType"));
	const projectRoot = input.projectRoot || config.app.appDir || process.cwd();
	const type = record.type;
	const component = type === "FULL" ? (input.component ?? "all") : type === "FILES" ? "files" : "database";
	const backupPath = resolveBackupPath(projectRoot, record.filePath);
	await statBackupArtifact(backupPath);
	if (!record.checksumSha256) {
		throw new BusinessError(t("backend.backup.checksumMissing"));
	}
	const actualChecksum = await calculateFileSha256(backupPath);
	if (actualChecksum !== record.checksumSha256) {
		throw new BusinessError(t("backend.backup.checksumMismatch"));
	}
	const snapshotType = type === "FULL" ? (component === "database" ? "DATABASE" : component === "files" ? "FILES" : "FULL") : type;
	// Relative to the backup root; buildPortableBackupCommand makes it absolute.
	const snapshotPath = `pre-restore-${record.id}-${Date.now()}.${platformArtifactExtension(snapshotType)}`;
	const isCompose = process.env.VCONTROLHUB_DEPLOY_MODE?.trim().toLowerCase() === "compose";
	if (isCompose) {
		return {
			teamId: record.teamId,
			id: record.id,
			type,
			component,
			filePath: record.filePath,
			checksumSha256: actualChecksum,
			checksumVerifiedAt: new Date().toISOString(),
			commands: buildComposeOfflineCommands({
				type,
				component,
				backupPath,
				snapshotPath,
				snapshotType,
				restoreSnapshot: type === "FULL" && component !== "database",
			}),
		};
	}
	const prefix = process.env.SERVICE_PREFIX || config.app.appSlug;
	const serviceCommands = IS_WINDOWS ? { stopServices: null, startServices: null } : offlineServiceCommands(prefix);
	const restore = buildBackupRestoreCommand({ projectRoot, backupPath: record.filePath, resolvedBackupPath: backupPath, type, component, confirm: true });
	const safetySnapshot = buildPortableBackupCommand({ projectRoot, outputPath: snapshotPath, type: snapshotType, restoreSnapshot: type === "FULL" && component !== "database" });
	return {
		id: record.id,
		teamId: record.teamId,
		type,
		component,
		filePath: record.filePath,
		checksumSha256: actualChecksum,
		checksumVerifiedAt: new Date().toISOString(),
		commands: {
			...serviceCommands,
			safetySnapshot: process.env.ENV_FILE ? restoreWithInstallationIdentity(safetySnapshot) : safetySnapshot,
			// The file just verified: records hold a path relative to the backup
			// storage root (BACKUP_DIR), not to the app directory the command
			// runs in, so the relative path pointed at a file that is not there.
			// The operator's shell need not have the running service's identity settings.
			restore: restoreWithInstallationIdentity(restore),
		},
	};
}

export type BackupDrillReport = {
	id: string;
	type: string;
	filePath: string;
	fileSize: number;
	checksum: { expected: string; actual: string; matched: boolean };
	checks: Array<{ name: string; status: "passed" | "failed"; detail: string }>;
	startedAt: string;
	completedAt: string;
	durationMs: number;
	safe: true;
};

/** Non-destructive restore drill: validates the restore artifact without changing data. */
type DrillInput = { id: string; projectRoot?: string; session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">; signal?: AbortSignal };
export async function drillBackupRecord(input: DrillInput): Promise<BackupDrillReport> {
	input.signal?.throwIfAborted();
	const release = await lockBackupArtifactReader(input.id);
	try {
		input.signal?.throwIfAborted();
		return await verifyDrill(input);
	} finally { await release(); }
}

async function verifyDrill(input: DrillInput): Promise<BackupDrillReport> {
	const started = new Date();
	const record = await getBackupRecord(input.id, input.session);
	if (!record) throw new NotFoundError(t("backend.backup.recordNotFound"));
	if (record.status !== "COMPLETED") throw new BusinessError(t("backend.backup.onlyCompletedCanDrill"));
	if (!record.checksumSha256) throw new BusinessError(t("backend.backup.checksumMissingDrill"));
	if (!isBackupType(record.type)) throw new ValidationError(t("backend.backup.invalidType"));
	const projectRoot = input.projectRoot || config.app.appDir || process.cwd();
	const backupPath = resolveBackupPath(projectRoot, record.filePath);
	const info = await statBackupArtifact(backupPath);
	if (!info.isFile() || info.size <= 0) throw new BusinessError(t("backend.backup.artifactEmpty"));
	const actualChecksum = await calculateFileSha256(backupPath, input.signal);
	if (actualChecksum !== record.checksumSha256) throw new BusinessError(t("backend.backup.checksumMismatch"));
	const checks: BackupDrillReport["checks"] = [
		{ name: "artifact", status: "passed", detail: `Readable regular file (${info.size} bytes)` },
		{ name: "sha256", status: "passed", detail: actualChecksum },
	];
	input.signal?.throwIfAborted();
	await verifyBackupPayload(record.type, backupPath, input.signal);
	input.signal?.throwIfAborted();
	checks.push({ name: "gzip", status: "passed", detail: "Compressed stream integrity verified" });
	if (record.type !== "DATABASE") checks.push({ name: "archive-index", status: "passed", detail: "All member paths and types verified" });
	if (record.type !== "FILES") checks.push({
		name: record.type === "FULL" ? "full-database" : "database-format", status: "passed",
		detail: "PostgreSQL dump header and completion marker verified",
	});
	const completed = new Date();
	return { id: record.id, type: record.type, filePath: record.filePath, fileSize: info.size, checksum: { expected: record.checksumSha256, actual: actualChecksum, matched: true }, checks, startedAt: started.toISOString(), completedAt: completed.toISOString(), durationMs: completed.getTime() - started.getTime(), safe: true };
}

export { getBackupPolicySummary } from "./policy-summary";

const retentionLogger = createLogger("backup-retention");

export type PruneOldBackupRecordsResult = {
	deletedRecords: number;
	filesDeleted: number;
	filesSkipped: number;
	fileErrors: string[];
	cutoff: Date;
	olderThanDays: number;
	keepLatestPerType: number;
	candidateIds: string[];
	oldestKeptByType: Record<string, Date | null>;
};

/**
 * Execute the retention plan. For each candidate:
 *   1. Resolve the file path through `resolveBackupPath` — that function
 *      rejects non-portable paths and absolute / `..` traversal, so we
 *      can only delete artifacts that are within the configured backup
 *      root.
 *   2. Remove the artifact. A missing file counts as removed
 *      (`filesSkipped`); real errors (e.g. EACCES) and paths that do not
 *      resolve go into `fileErrors`.
 *   3. Delete the DB row only once its artifact is gone. A row whose file
 *      could not be removed stays listed and is retried by the next run:
 *      deleting it would leave a backup on disk that nothing lists.
 *
 * Returns a small summary suitable for the durable-job completion
 * payload and the UI toast.
 */
export async function pruneOldBackupRecordsNow(input: {
	olderThanDays?: number;
	keepLatestPerType?: number;
	projectRoot?: string;
	teamId?: string | null;
	/**
	 * Only the backups of this schedule (null: only manual backups). Left out,
	 * every backup of the customer counts — the explicit cleanup action.
	 */
	scheduleId?: string | null;
	/**
	 * The platform's own backups: those no customer owns (made in the all-customers view). Only for a caller
	 * that acts for the platform; without a customer the call otherwise refuses, so it can never reach
	 * every customer's backups.
	 */
	platformScope?: boolean;
	/** Optional lease-abort signal from a durable retention worker. */
	signal?: AbortSignal;
} = {}): Promise<PruneOldBackupRecordsResult> {
	input.signal?.throwIfAborted();
	const projectRoot = input.projectRoot || config.app.appDir || process.cwd();
	// Fail closed: without an explicit teamId, never list/delete all tenants'
	// backups (listBackupRecords() with no session uses where:{}).
	const teamId = typeof input.teamId === "string" && input.teamId.trim() ? input.teamId.trim() : null;
	// One schedule's own backups are a boundary of their own. A platform
	// schedule made in the all-customers view has no customer: its retention
	// was refused here on every run and its backups piled up until the disk
	// filled.
	const scheduleOnly = typeof input.scheduleId === "string" && input.scheduleId.trim() !== "";
	if (!teamId && !scheduleOnly && !input.platformScope) {
		retentionLogger.warn("backup retention skipped: teamId required to avoid cross-tenant prune", {
			hasTeamId: Boolean(input.teamId),
		});
		const olderThanDays = input.olderThanDays ?? DEFAULT_RETENTION_DAYS;
		const keepLatestPerType = input.keepLatestPerType ?? DEFAULT_KEEP_LATEST_PER_TYPE;
		return {
			deletedRecords: 0,
			filesDeleted: 0,
			filesSkipped: 0,
			fileErrors: ["teamId required for backup retention"],
			cutoff: new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000),
			olderThanDays,
			keepLatestPerType,
			candidateIds: [],
			oldestKeptByType: {},
		};
	}
	// Prefer candidates likely to be pruned: completed/failed older than cutoff, larger page.
	const olderThanDays = input.olderThanDays ?? DEFAULT_RETENTION_DAYS;
	const cutoffForQuery = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
	const records = await prisma.backupRecord.findMany({
		where: {
			...(teamId ? { teamId } : input.platformScope ? { teamId: null } : {}),
			...(input.scheduleId !== undefined ? { scheduleId: input.scheduleId } : {}),
			OR: [
				{ status: { in: ["COMPLETED", "FAILED", "VOIDED"] }, createdAt: { lt: cutoffForQuery } },
				{ status: "PRUNING" },
				// still load recent completed so keepLatestPerType can protect newest
				{ status: "COMPLETED" },
			],
		},
		orderBy: [{ createdAt: "desc" }, { id: "asc" }],
	});
	const plan = pruneOldBackupRecords(records, {
		olderThanDays: input.olderThanDays,
		keepLatestPerType: input.keepLatestPerType,
	});
	// FAILED/VOIDED rows older than the cutoff go too: the policy only
	// nominates COMPLETED ones, so failures and their partial files piled up and
	// pushed real backups out of the page's 200-row window.
	for (const record of records) {
		if (!["FAILED", "VOIDED", "PRUNING"].includes(record.status)) continue;
		if (record.status !== "PRUNING" && record.createdAt >= plan.cutoff) continue;
		plan.candidates.push({
			id: record.id,
			type: record.type,
			filePath: record.filePath ?? null,
			completedAt: record.completedAt ?? record.createdAt,
			reason: "failed-expired",
		});
	}

	let filesDeleted = 0;
	let filesSkipped = 0;
	const fileErrors: string[] = [];
	const deletedIds: string[] = [];

	const observed = new Map(records.map((record) => [record.id, record]));
	for (const candidate of plan.candidates) {
		input.signal?.throwIfAborted();
		const record = observed.get(candidate.id)!;
		// Commit the claim before touching the filesystem. A worker crash, even
		// after unlink but before DB commit, leaves a resumable, non-retryable row.
		if (!await claimIdleBackupForPruning(record, input.signal)) continue;

		try {
			const artifactKey = backupArtifactKey(record.filePath);
			const outcome = await prisma.$transaction(async (tx) => {
				// Two historical records can share a filename. Serialize their
				// reference checks so the last committed removal unlinks the file.
				await lockForTransaction(tx, "backup-retention-path", artifactKey);
				input.signal?.throwIfAborted();
				const removed = await tx.backupRecord.deleteMany({ where: { id: record.id, status: "PRUNING" } });
				if (!removed.count) return "already-removed";
				const shared = await hasBackupArtifactReference(tx, artifactKey);
				input.signal?.throwIfAborted();
				if (shared) return "shared";
				const fullPath = resolveBackupPath(projectRoot, record.filePath);
				try {
					input.signal?.throwIfAborted();
					await rm(fullPath);
					return "deleted";
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
					throw error;
				}
			});
			if (outcome === "already-removed") continue;
			deletedIds.push(record.id);
			if (outcome === "deleted") filesDeleted++;
			else filesSkipped++;
		} catch (error) {
			input.signal?.throwIfAborted();
			const message = error instanceof Error ? error.message : String(error);
			fileErrors.push(`${candidate.id}: ${message.slice(0, 200)}`);
			retentionLogger.warn("backup retention: cleanup failed", { backupId: record.id, error: message });
		}
	}

	const result: PruneOldBackupRecordsResult = {
		deletedRecords: deletedIds.length,
		filesDeleted,
		filesSkipped,
		fileErrors,
		cutoff: plan.cutoff,
		olderThanDays: plan.olderThanDays,
		keepLatestPerType: plan.keepLatestPerType,
		candidateIds: deletedIds,
		oldestKeptByType: plan.oldestKeptByType,
	};
	retentionLogger.info("backup retention: plan executed", {
		deletedRecords: result.deletedRecords,
		filesDeleted: result.filesDeleted,
		filesSkipped: result.filesSkipped,
		fileErrors: result.fileErrors.length,
		cutoff: result.cutoff.toISOString(),
	});
	return result;
}
