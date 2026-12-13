import { verifyBackupPayload } from "../../../scripts/lib/backup-common.mjs";
import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * Cross-environment backup migration packages.
 *
 * Design (safe, portable, non-destructive by default):
 * 1) Export a COMPLETED BackupRecord into a self-describing package:
 *      migration-packages/<id>/
 *        manifest.json
 *        payload.<ext>          (copy of backup artifact)
 * 2) Import a package directory (or tarball path under backup root):
 *      validate manifest + sha256 of payload
 *      copy payload into portable backups/ path
 *      create COMPLETED BackupRecord ready for restore/drill
 * 3) Wizard never auto-restores; restore still requires RESTORE confirm
 *    via the existing restore pipeline.
 */
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { access, lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, teamWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { createLogger } from "@/lib/logging";
import { dateToISO } from "@/lib/system/export-serialization";
import { stringifyWithBigInt } from "@/lib/format/bigint-json";
import { isPlatformAdmin } from "@/lib/system/platform-admin";
import { sha256File } from "@/lib/crypto/sha256-file";

import { t } from "@/lib/i18n/service-translations";
import { backupArtifactId, platformArtifactExtension } from "./artifact";
import {
  assertInsidePackageRoot, assertRealPath, assertSafePackageId, migrationProjectRoot, packagesRoot,
  MIGRATION_MANIFEST_VERSION, MIGRATION_PACKAGE_DIR, readMigrationManifest, resolveMigrationPackageDir,
  writeMigrationTarball, type MigrationManifest,
} from "./migration-archive";
import {
  assertPortableBackupPath,
  backupKind,
  buildBackupFilePath,
  getBackupStorageRoot,
  isBackupType,
  resolveBackupPath,
  type BackupType,
} from "./service-types";

const logger = createLogger("backup:migration");

export {
  MIGRATION_MANIFEST_VERSION, MIGRATION_PACKAGE_DIR, readMigrationManifest, resolveMigrationPackageDir,
  type MigrationManifest,
};

export type MigrationExportResult = {
  packageId: string;
  packageRelativeDir: string;
  manifestRelativePath: string;
  payloadRelativePath: string;
  absoluteDir: string;
  tarballRelativePath: string | null;
  manifest: MigrationManifest;
};

export type MigrationValidateResult = {
  ok: boolean;
  packageDir: string;
  manifest: MigrationManifest;
  payloadAbsolutePath: string;
  checksumMatches: boolean;
  sizeMatches: boolean;
  issues: string[];
};

export type MigrationImportResult = {
  backupId: string;
  filePath: string;
  type: BackupType;
  checksumSha256: string;
  fileSize: number;
  packageId: string;
  manifest: MigrationManifest;
};

type MigrationSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

async function copyPrivateArtifact(source: string, destination: string) {
  const handle = await open(destination, "wx", 0o600);
  try {
    await pipeline(createReadStream(source), handle.createWriteStream());
  } catch (error) {
    await handle.close();
    await rm(destination, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
}

function assertMigrationTeamAccess(
  manifest: MigrationManifest,
  session?: MigrationSession | null,
) {
  // A platform admin may open any package; everyone else is held to the
  // team stamp. Go through the shared helper so the definition of "platform
  // admin" stays in one place (it must never be a direct permission grant).
  if (!session || isPlatformAdmin(session)) return;
  const sourceTeamId = manifest.source?.teamId ?? null;
  // Legacy null-team packages follow the existing shared backup policy. A
  // stamped package is visible only from the matching current team.
  if (sourceTeamId !== null && sourceTeamId !== session.currentTeamId) {
    throw new ForbiddenError(t("backend.backup.packageTeamForbidden"));
  }
}

export async function validateMigrationPackage(
  packageRef: string,
  root = migrationProjectRoot(),
  session?: MigrationSession | null,
): Promise<MigrationValidateResult & { cleanup?: () => Promise<void> }> {
  const resolved = await resolveMigrationPackageDir(packageRef, root);
  try {
    const issues: string[] = [];
    const manifest = await readMigrationManifest(resolved.packageDir);
    assertMigrationTeamAccess(manifest, session);
    const payloadAbsolutePath = resolve(resolved.packageDir, manifest.backup.payloadFileName);
    assertInsidePackageRoot(resolved.packageDir, payloadAbsolutePath);
    try {
      const payloadInfo = await lstat(payloadAbsolutePath);
      if (payloadInfo.isFile()) await assertRealPath(payloadAbsolutePath);
      if (!payloadInfo.isFile()) {
        issues.push(`payload is not a regular file: ${manifest.backup.payloadFileName}`);
      }
    } catch {
      issues.push(`payload missing: ${manifest.backup.payloadFileName}`);
    }

    let checksumMatches = false;
    let sizeMatches = false;
    if (issues.length === 0) {
      const info = await stat(payloadAbsolutePath);
      sizeMatches = info.size === manifest.backup.fileSize;
      if (!sizeMatches) {
        issues.push(
          `payload size mismatch: expected ${manifest.backup.fileSize}, got ${info.size}`,
        );
      }
      const digest = await sha256File(payloadAbsolutePath);
      checksumMatches = digest.toLowerCase() === manifest.backup.checksumSha256.toLowerCase();
      if (!checksumMatches) {
        issues.push("payload sha256 does not match manifest");
      }
    }

    if (!issues.length) {
      try {
        await verifyBackupPayload(manifest.backup.type, payloadAbsolutePath);
      } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
      }
    }

    return {
      ok: issues.length === 0,
      packageDir: resolved.packageDir,
      manifest,
      payloadAbsolutePath,
      checksumMatches,
      sizeMatches,
      issues,
      cleanup: resolved.cleanup,
    };
  } catch (error) {
    await resolved.cleanup?.();
    throw error;
  }
}

export async function exportMigrationPackage(input: {
  backupId: string;
  session?: MigrationSession;
  projectRoot?: string;
  note?: string;
}): Promise<MigrationExportResult> {
  const root = input.projectRoot || migrationProjectRoot();
  const record = input.session && !isGlobalTeamManager(input.session)
    ? await prisma.backupRecord.findFirst({
        where: { id: input.backupId, ...teamWhere(input.session) },
      })
    : await prisma.backupRecord.findUnique({ where: { id: input.backupId } });

  if (!record) throw new NotFoundError(t("backend.backup.recordNotFound"));
  if (record.status !== "COMPLETED") {
    throw new BusinessError(t("backend.backup.onlyCompletedCanMigrate"));
  }
  if (!isBackupType(record.type)) throw new ValidationError(t("backend.backup.invalidType"));

  const sourcePath = resolveBackupPath(root, record.filePath);
  const sourceInfo = await stat(sourcePath).catch(() => null);
  if (!sourceInfo?.isFile()) {
    throw new BusinessError(t("backend.backup.artifactMissing"));
  }

  await assertRealPath(sourcePath);
  if (!sourceInfo.size) throw new BusinessError(t("backend.backup.artifactEmpty"));

  const packageId = `mig-${backupArtifactId()}`;
  const packageRelativeDir = `${MIGRATION_PACKAGE_DIR}/${packageId}`;
  const absoluteDir = join(getBackupStorageRoot(root), packageRelativeDir);
  const payloadFileName = `payload.${platformArtifactExtension(record.type)}`;
  await mkdir(dirname(absoluteDir), { recursive: true });
  await assertRealPath(dirname(absoluteDir));
  const staging = await mkdtemp(join(dirname(absoluteDir), ".export-"));
  let manifest: MigrationManifest;
  try {
    const payload = join(staging, payloadFileName);
    await copyPrivateArtifact(sourcePath, payload);
    const checksum = await sha256File(payload);
    if (record.checksumSha256 && checksum !== record.checksumSha256.toLowerCase()) {
      throw new BusinessError(t("backend.backup.checksumMismatch"));
    }
    const payloadSize = (await stat(payload)).size;
    manifest = {
      version: MIGRATION_MANIFEST_VERSION,
      packageId,
      createdAt: dateToISO(new Date()),
      source: {
        app: "VControlHub",
        hostname: config.app.hostname || "unknown",
        recordId: record.id,
        teamId: record.teamId ?? null,
      },
      backup: {
        type: record.type,
        originalFilePath: record.filePath,
        payloadFileName,
        fileSize: payloadSize,
        checksumSha256: checksum,
        note: input.note?.trim() || record.note || null,
        completedAt: dateToISO(record.completedAt),
      },
      instructions: {
        import:
          "On the target VControlHub host: place this package under BACKUP_DIR/migration-packages/ (or upload), then use Migration Wizard → Import & Register. Validation checks sha256 before creating a COMPLETED BackupRecord.",
        restore:
          "After import, run a restore drill first (non-destructive). Restore is offline: Restore on the imported record verifies its checksum and gives the runbook — stop the platform services, take the safety snapshot, run the restore command, start the services.",
      },
    };
    await verifyBackupPayload(record.type, payload);
    await writeFile(join(staging, "manifest.json"), `${stringifyWithBigInt(manifest, 2)}\n`, "utf8");
    await rename(staging, absoluteDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  // Optional convenience tarball next to the directory
  const tarRelative = `${packageRelativeDir}.tar.gz`;
  const tarAbsolute = join(getBackupStorageRoot(root), tarRelative);
  let tarballRelativePath: string | null = null;
  try {
    await writeMigrationTarball(absoluteDir, tarAbsolute);
    tarballRelativePath = tarRelative;
  } catch (error) {
    logger.warn("migration package tarball creation failed (directory package still valid)", {
      packageId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  logger.info("migration package exported", {
    packageId,
    backupId: record.id,
    type: record.type,
    size: manifest.backup.fileSize,
  });

  return {
    packageId,
    packageRelativeDir,
    manifestRelativePath: `${packageRelativeDir}/manifest.json`,
    payloadRelativePath: `${packageRelativeDir}/${payloadFileName}`,
    absoluteDir,
    tarballRelativePath,
    manifest,
  };
}

export async function importMigrationPackage(input: {
  packageRef: string;
  session?: MigrationSession;
  projectRoot?: string;
  note?: string;
}): Promise<MigrationImportResult> {
  const root = input.projectRoot || migrationProjectRoot();
  const validated = await validateMigrationPackage(input.packageRef, root, input.session);
  try {
    if (!validated.ok) {
      throw new ValidationError(
        apiCopy("apiCopy.migration.package.validation.failed.d3ca05a5", { v0: String(validated.issues.join("; ")) }),
      );
    }

    const { manifest, payloadAbsolutePath } = validated;
    const type = manifest.backup.type;
    // Exclusive copy: two imports stamped in the same millisecond used to
    // share one path, and the second silently overwrote the first backup
    // while both records said COMPLETED. A taken name gets a random suffix.
    let portablePath = buildBackupFilePath(type);
    let destAbsolute = "";
    for (let attempt = 0; ; attempt += 1) {
      assertPortableBackupPath(portablePath);
      destAbsolute = resolveBackupPath(root, portablePath);
      await mkdir(dirname(destAbsolute), { recursive: true });
      await assertRealPath(dirname(destAbsolute));
      try {
        await copyPrivateArtifact(payloadAbsolutePath, destAbsolute);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 3) throw error;
        portablePath = buildBackupFilePath(type).replace(/(\.(?:sql|tar)\.gz)$/, `-${randomUUID().slice(0, 8)}$1`);
      }
    }

    // The copy belongs to this import until a record names it: any failure
    // before that (a mismatch, or the record write itself) removes it, or a
    // retry left an unlisted full copy behind and made another.
    let fileInfo: Awaited<ReturnType<typeof stat>>;
    let checksum: string;
    let record: Awaited<ReturnType<typeof prisma.backupRecord.create>>;
    try {
      fileInfo = await stat(destAbsolute);
      checksum = await sha256File(destAbsolute);
      if (checksum.toLowerCase() !== manifest.backup.checksumSha256.toLowerCase()) {
        throw new BusinessError(t("backend.backup.importChecksumMismatch"));
      }

      const noteParts = [
        `Imported migration package ${manifest.packageId}`,
        `sourceHost=${manifest.source.hostname}`,
        `sourceRecord=${manifest.source.recordId}`,
        input.note?.trim() || "",
        manifest.backup.note || "",
      ].filter(Boolean);

      record = await prisma.backupRecord.create({
        data: {
          type,
          typeV2: backupKind(type),
          jobId: null,
          status: "COMPLETED",
          filePath: portablePath,
          fileSize: String(fileInfo.size),
          checksumSha256: checksum,
          note: noteParts.join(" | ").slice(0, 1000),
          completedAt: new Date(),
          createdBy: input.session?.userId ?? null,
          teamId: null,
        },
      });
    } catch (error) {
      await rm(destAbsolute, { force: true }).catch(() => undefined);
      throw error;
    }

    logger.info("migration package imported", {
      packageId: manifest.packageId,
      backupId: record.id,
      type,
      size: fileInfo.size,
    });

    return {
      backupId: record.id,
      filePath: portablePath,
      type,
      checksumSha256: checksum,
      fileSize: fileInfo.size,
      packageId: manifest.packageId,
      manifest,
    };
  } finally {
    if (validated.cleanup) await validated.cleanup();
  }
}

type MigrationPackageSummary = {
  packageId: string;
  relativeDir: string;
  createdAt: string | null;
  type: string | null;
  fileSize: number | null;
  hasTarball: boolean;
  sourceTeamId?: string | null;
};

/** List exported package directories under migration-packages/. */
export async function listMigrationPackages(
  root = migrationProjectRoot(),
  session?: { currentTeamId: string | null; roles?: string[] } | null,
): Promise<MigrationPackageSummary[]> {
  const rootDir = packagesRoot(root);
  try {
    await access(rootDir);
  } catch {
    return [];
  }
  await assertRealPath(rootDir);
  const entries = await readdir(rootDir, { withFileTypes: true });
  const results: MigrationPackageSummary[] = [];

  // Non-admin team sessions only see packages whose manifest source.teamId matches
  // (or legacy null packages — still visible under teamWhere-null policy).
  const isAdmin = Boolean(session?.roles?.includes("admin"));
  const teamId = session?.currentTeamId ?? null;
  const filterByTeam = Boolean(session && !isAdmin);

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const packageId = assertSafePackageId(entry.name);
      const relativeDir = `${MIGRATION_PACKAGE_DIR}/${packageId}`;
      const dir = join(rootDir, packageId);
      const manifest = await readMigrationManifest(dir).catch(() => null);
      if (!manifest) continue;
      const sourceTeamId = manifest.source.teamId;
      // Team-scoped list: include this team's packages and legacy unscoped packages.
      if (filterByTeam && sourceTeamId !== null && sourceTeamId !== teamId) {
        continue;
      }
      const tarPath = join(getBackupStorageRoot(root), `${relativeDir}.tar.gz`);
      const hasTarball = await lstat(tarPath)
        .then((s) => s.isFile())
        .catch(() => false);
      results.push({
        packageId,
        relativeDir,
        createdAt: manifest?.createdAt ?? null,
        type: manifest?.backup.type ?? null,
        fileSize: manifest?.backup.fileSize ?? null,
        hasTarball,
        sourceTeamId,
      });
    } catch {
      // skip non-package dirs
    }
  }

  return results.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}
