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
 */
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { stat } from "node:fs/promises";
import { sha256File } from "@/lib/crypto/sha256-file";
import { shellQuote } from "@/lib/shell-quote";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { lockBackupArtifactReader } from "./artifact-reader-claim";
import { restoreImpact } from "./restore-impact";
import { hasBackupContent, platformArtifactExtension } from "./artifact";
import { restoreServiceUnits } from "../../../scripts/lib/backup-common.mjs";
import { rehearseRestore } from "../../../scripts/lib/restore-drill.mjs";
import { verifyBackupPayload } from "../../../scripts/lib/backup-verify.mjs";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config/env";
import { BusinessError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import type { SessionPayload } from "@/lib/auth/session";
import { runBackupCommand } from "./command-runner";
import { isBackupType, resolveBackupPath } from "./service-types";
import { backupArguments, buildBackupRestoreCommand, buildPortableBackupCommand, buildRestoreVerificationCommand, restoreArguments } from "./service-commands";
import { IS_WINDOWS } from "@/lib/runtime/platform-paths";
import {
  type BackupJobClaim,
  canCreatePlatformBackup,
  createBackupRecord,
  getBackupRecord,
  updateBackupRecordStatus,
} from "./service-crud";
import { uploadBackupToOffsite } from "./offsite-uploader";
import { t } from "@/lib/i18n/service-translations";

export { type PruneOldBackupRecordsResult, pruneOldBackupRecordsNow } from "./retention-execution";

const offsiteUploadLogger = createLogger("backup-offsite-uploader");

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
  if (input.claim && record.jobId !== input.claim.id) throw new LeaseLostError(input.claim.id);
  const attempt = { jobId: record.jobId };
  input.signal?.throwIfAborted();
  const ownerId = input.requestedBy === undefined ? record.createdBy : input.requestedBy;
  const authorized = ownerId ? await canCreatePlatformBackup(ownerId) : input.requestedBy === undefined && !record.scheduleId;
  if (!authorized) {
    const reason = encodeStructuredMessage({ code: "backend.execution.ownerInactive" });
    await prisma.backupRecord.updateMany({
      where: { id: record.id, ...attempt, status: "PENDING", updatedAt: record.updatedAt },
      data: { status: "FAILED", errorMessage: reason, completedAt: new Date() },
    });
    throw new ForbiddenError(input.claim ? reason : t("backend.execution.ownerInactive"));
  }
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
    await runBackupCommand(backupArguments({ type: record.type, outputPath }), {
      cwd: projectRoot, signal: input.signal,
      env: { ...process.env, APP_DIR: projectRoot, ...(record.type === "FULL" ? { BACKUP_REQUIRE_COVERAGE: "1" } : {}) },
    });
    const fileInfo = await stat(outputPath);
    if (!hasBackupContent(fileInfo.size)) {
      throw new BusinessError(encodeStructuredMessage({
        code: "apiCopy.backup.artifact.is.empty.or.too.small.bytes.treating.as.failed.f5213af8", params: { v0: fileInfo.size },
      }));
    }
    const checksumSha256 = await sha256File(outputPath, input.signal);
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
    return updateBackupRecordStatus(record.id, {
      status: "FAILED", completedAt: new Date(),
      errorMessage: limitStoredMessage(error instanceof Error ? error.message : String(error)),
    }, { filePath: record.filePath, claim: input.claim });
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

/** A host may lack the backup units: an upgrade adds them only where both are missing, and does not require them.
 * Stop the timer before the oneshot it triggers; restore scheduling via the timer, not a new backup run. */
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
  const { SERVICE_PREFIX, APP_USER, ENV_FILE, RUNTIME_ENV_FILE } = process.env;
  if (IS_WINDOWS) {
    const parts = [
      APP_USER && `$env:APP_USER='${APP_USER.replaceAll("'", "''")}'`,
      ENV_FILE && `$env:ENV_FILE='${ENV_FILE.replaceAll("'", "''")}'`,
      RUNTIME_ENV_FILE && `$env:RUNTIME_ENV_FILE='${RUNTIME_ENV_FILE.replaceAll("'", "''")}'`,
    ].filter(Boolean);
    return parts.length ? `${parts.join("; ")}; ${command}` : command;
  }
  const settings = [
    SERVICE_PREFIX && `SERVICE_PREFIX=${shellQuote(SERVICE_PREFIX)}`,
    APP_USER && `APP_USER=${shellQuote(APP_USER)}`,
    ENV_FILE && `ENV_FILE=${shellQuote(ENV_FILE)}`,
    RUNTIME_ENV_FILE && `RUNTIME_ENV_FILE=${shellQuote(RUNTIME_ENV_FILE)}`,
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
  const node = (args: string[]) => ["node", ...args].map(shellQuote).join(" ");
  const snapshotArgs = node(backupArguments({ type: input.snapshotType, restoreSnapshot: input.restoreSnapshot, outputPath: `/app/backups/${input.snapshotPath}` }));
  const restoreArgs = node(restoreArguments({ type: input.type, component: input.component, backupPath: input.backupPath, appDir: "/app" }));
  return {
    stopServices: "docker compose stop app",
    safetySnapshot: `${composeRun} app ${snapshotArgs}`,
    restore: `${composeRun} -e CONFIRM_RESTORE=1 -e VCONTROLHUB_SERVICE_UNITS=none app ${restoreArgs}`,
    startServices: "docker compose up -d" + (input.type === "FULL" && input.component !== "files" ? " --force-recreate" : "") +
      " app && docker compose exec -T app node scripts/lib/check-restored-services.mjs",
    verifyServices: null,
  };
}

export type OfflineRestorePlan = {
  id: string;
  type: string;
  component: "database" | "files" | "all";
  filePath: string;
  checksumSha256: string;
  checksumVerifiedAt: string;
  impact: Awaited<ReturnType<typeof restoreImpact>>;
  commands: {
    /** null where the platform does not run under systemd (Windows). */
    stopServices: string | null;
    safetySnapshot: string;
    restore: string;
    startServices: string | null;
    /** Where startup is manual, run this check after starting the services. */
    verifyServices: string | null;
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
  signal?: AbortSignal;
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
  const actualChecksum = await sha256File(backupPath, input.signal);
  if (actualChecksum !== record.checksumSha256) {
    throw new BusinessError(t("backend.backup.checksumMismatch"));
  }
  const plan = {
    id: record.id, teamId: record.teamId, type, component, filePath: record.filePath,
    checksumSha256: actualChecksum, checksumVerifiedAt: new Date().toISOString(),
    impact: await restoreImpact(type, component, backupPath, input.signal),
  };
  const snapshotType = type === "FULL" ? (component === "database" ? "DATABASE" : component === "files" ? "FILES" : "FULL") : type;
  // Relative to the backup root; buildPortableBackupCommand makes it absolute.
  const snapshotPath = `pre-restore-${record.id}-${Date.now()}.${platformArtifactExtension(snapshotType)}`;
  const isCompose = process.env.VCONTROLHUB_DEPLOY_MODE?.trim().toLowerCase() === "compose";
  if (isCompose) {
    return {
      ...plan,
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
  const verify = restoreWithInstallationIdentity(buildRestoreVerificationCommand(projectRoot));
  const restore = buildBackupRestoreCommand({ projectRoot, backupPath: record.filePath, resolvedBackupPath: backupPath, type, component, confirm: true });
  const safetySnapshot = buildPortableBackupCommand({ projectRoot, outputPath: snapshotPath, type: snapshotType, restoreSnapshot: type === "FULL" && component !== "database" });
  return {
    ...plan,
    commands: {
      stopServices: serviceCommands.stopServices,
      startServices: serviceCommands.startServices && `${serviceCommands.startServices} && ${verify}`,
      verifyServices: serviceCommands.startServices ? null : verify,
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
  const actualChecksum = await sha256File(backupPath, input.signal);
  if (actualChecksum !== record.checksumSha256) throw new BusinessError(t("backend.backup.checksumMismatch"));
  const checks: BackupDrillReport["checks"] = [
    { name: "artifact", status: "passed", detail: `Readable regular file (${info.size} bytes)` },
    { name: "sha256", status: "passed", detail: actualChecksum },
  ];
  input.signal?.throwIfAborted();
  await verifyBackupPayload(record.type, backupPath, { signal: input.signal, appDir: projectRoot });
  input.signal?.throwIfAborted();
  checks.push({ name: "gzip", status: "passed", detail: "Compressed stream integrity verified" });
  if (record.type !== "DATABASE") checks.push({ name: "archive-index", status: "passed", detail: "All member paths and types verified" });
  if (record.type !== "FILES") checks.push({
    name: record.type === "FULL" ? "full-database" : "database-format", status: "passed",
    detail: "Complete PostgreSQL dump whose every statement the restore accepts",
  });
  if (record.type !== "FILES" && process.env.BACKUP_DRILL_DATABASE_URL?.trim()) {
    const counts = await rehearseRestore({
      type: record.type, archive: backupPath, checksum: actualChecksum,
      appDir: config.app.appDir || process.cwd(), signal: input.signal, timeoutMs: config.backup.commandTimeoutMs,
    });
    checks.push(
      { name: "isolated-import", status: "passed", detail: "Restored into a disposable database" },
      { name: "release-migration", status: "passed", detail: "Release migrations and seed completed" },
      { name: "business-data", status: "passed", detail: JSON.stringify(counts) },
    );
    if (record.type === "FULL") checks.push({ name: "file-history", status: "passed", detail: String(counts.versions) });
  }
  input.signal?.throwIfAborted();
  const completed = new Date();
  return { id: record.id, type: record.type, filePath: record.filePath, fileSize: info.size, checksum: { expected: record.checksumSha256, actual: actualChecksum, matched: true }, checks, startedAt: started.toISOString(), completedAt: completed.toISOString(), durationMs: completed.getTime() - started.getTime(), safe: true };
}

export { getBackupPolicySummary } from "./policy-summary";
