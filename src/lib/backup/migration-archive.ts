import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { config } from "@/lib/config/env";
import { BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { backupDir } from "@/lib/runtime/data-dirs";
import { resolveLocalTarBinary } from "@/lib/runtime/tar-binary";
import { archiveMemberPath } from "@/lib/system/export-serialization";
import { assertPortableBackupPath } from "./service-types";

const runFile = promisify(execFile);

export const MIGRATION_MANIFEST_VERSION = 1 as const;
export const MIGRATION_PACKAGE_DIR = "migration-packages";

const manifestSchema = z.object({
  version: z.literal(MIGRATION_MANIFEST_VERSION),
  packageId: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  source: z.object({
    app: z.literal("VControlHub"), hostname: z.string().trim().min(1), recordId: z.string().trim().min(1),
    teamId: z.string().min(1).nullable(),
  }),
  backup: z.object({
    type: z.enum(["DATABASE", "FILES", "FULL"]), originalFilePath: z.string().min(1), payloadFileName: z.string().min(1),
    fileSize: z.number().int().positive(), checksumSha256: z.string().regex(/^[a-f0-9]{64}$/i),
    note: z.string().nullable(), completedAt: z.iso.datetime({ offset: true }).nullable(),
  }),
  instructions: z.object({ import: z.string(), restore: z.string() }),
});
export type MigrationManifest = z.infer<typeof manifestSchema>;

export function migrationProjectRoot() {
  return config.app.appDir || process.cwd();
}

export function packagesRoot(root: string) {
  return join(backupDir(root), MIGRATION_PACKAGE_DIR);
}

export function assertInsidePackageRoot(root: string, candidate: string) {
  const rel = relative(root, candidate);
  if (isAbsolute(rel) || rel.startsWith("..") || resolve(root, rel) !== candidate) {
    throw new ValidationError(t("backend.backup.packageOutsideRoot"));
  }
}

/** Compare every existing path component with its real path, including the backup root. */
export async function assertRealPath(file: string) {
  const absolute = resolve(file);
  if (await realpath(absolute) === absolute) return;
  // Windows also expands short 8.3 names in realpath. Inspect the components
  // to distinguish an ordinary alias from a junction or symbolic link.
  for (let part = absolute; part !== dirname(part); part = dirname(part)) {
    if ((await lstat(part)).isSymbolicLink()) throw new ValidationError(t("backend.backup.packageOutsideRoot"));
  }
}

export function assertSafePackageId(id: string): string {
  const value = id.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,80}$/.test(value)) {
    throw new ValidationError(t("backend.backup.migrationIdInvalid"));
  }
  return value;
}

/**
 * Resolve a user-supplied package location to an absolute directory under
 * the backup storage root. Accepts:
 *  - migration-packages/<id>
 *  - absolute path already under backup root
 *  - path to a .tar.gz package that will be extracted into a temp dir
 */
export async function resolveMigrationPackageDir(
  packageRef: string,
  root = migrationProjectRoot(),
): Promise<{ packageDir: string; cleanup?: () => Promise<void> }> {
  const ref = packageRef.trim();
  if (!ref) throw new ValidationError(t("backend.backup.packagePathRequired"));

  const storageRoot = backupDir(root);
  let candidate = ref;

  if (!isAbsolute(ref)) {
    // portable relative under backup root
    const portable = assertPortableBackupPath(ref.replace(/^\.?\//, ""));
    candidate = join(storageRoot, portable);
  }

  // must stay under storage root (path-boundary, not naive string prefix)
  const resolvedRoot = resolve(storageRoot);
  const resolvedCandidate = resolve(candidate);
  assertInsidePackageRoot(resolvedRoot, resolvedCandidate);
  candidate = resolvedCandidate;

  const info = await lstat(candidate).catch(() => null);
  if (!info) throw new NotFoundError(t("backend.backup.packagePathNotFound"));

  await assertRealPath(resolvedRoot);
  await assertRealPath(candidate);
  if (info.isDirectory()) {
    return { packageDir: candidate };
  }

  // file: only accept .tar.gz under storage root — extract to temp under packages root
  if (!info.isFile() || (!candidate.endsWith(".tar.gz") && !candidate.endsWith(".tgz"))) {
    throw new ValidationError(t("backend.backup.packageMustBeDirOrTgz"));
  }

  const parent = packagesRoot(root);
  await mkdir(parent, { recursive: true });
  await assertRealPath(parent);
  const extractDir = await mkdtemp(join(parent, "import-"));
  try {
    const [{ stdout: memberNames }, { stdout: memberDetails }] = await Promise.all([
      runFile(resolveLocalTarBinary(), ["-tzf", candidate], {
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      }),
      runFile(resolveLocalTarBinary(), ["-tvzf", candidate], {
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      }),
    ]);
    for (const member of memberNames.split("\n").filter(Boolean)) {
      const { path, hasTraversal } = archiveMemberPath(member);
      if (path.startsWith("/") || hasTraversal) {
        throw new ValidationError(t("backend.backup.archiveMemberUnsafe", { member }));
      }
    }
    for (const detail of memberDetails.split("\n").filter(Boolean)) {
      const type = detail[0];
      if (type !== "-" && type !== "d") {
        throw new ValidationError(t("backend.backup.archiveRegularOnly"));
      }
    }

    // Prefer GNU tar --restrict when available; always re-verify no path escape after extract.
    await runFile(resolveLocalTarBinary(), ["-xzf", candidate, "-C", extractDir, "--restrict"], {
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
    }).catch(async () => {
      // BusyBox/older tar may not support --restrict; fall back then verify members.
      await rm(extractDir, { recursive: true, force: true });
      await mkdir(extractDir, { recursive: true, mode: 0o700 });
      await runFile(resolveLocalTarBinary(), ["-xzf", candidate, "-C", extractDir, "--no-same-owner", "--no-same-permissions"], {
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024,
      });
    });
  } catch (error) {
    await rm(extractDir, { recursive: true, force: true }).catch(() => undefined);
    throw new BusinessError(
      t("backend.backup.extractMigrationPackageFailed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  // Reject path traversal / absolute members that land outside extractDir.
  async function assertNoEscape(dir: string, rootAbs: string): Promise<void> {
    const kids = await readdir(dir, { withFileTypes: true });
    for (const kid of kids) {
      const abs = resolve(dir, kid.name);
      assertInsidePackageRoot(rootAbs, abs);
      if (kid.isSymbolicLink() || (!kid.isDirectory() && !kid.isFile())) {
        throw new ValidationError(t("backend.backup.archiveRegularOnly"));
      }
      if (kid.isDirectory()) await assertNoEscape(abs, rootAbs);
    }
  }
  try {
    await assertNoEscape(extractDir, resolve(extractDir));
    const entries = await readdir(extractDir);
    const only = entries.length === 1 ? join(extractDir, entries[0]!) : null;
    const packageDir = only && (await stat(only)).isDirectory() ? only : extractDir;
    return { packageDir, cleanup: () => rm(extractDir, { recursive: true, force: true }) };
  } catch (error) {
    await rm(extractDir, { recursive: true, force: true });
    throw error;
  }
}

export async function readMigrationManifest(packageDir: string): Promise<MigrationManifest> {
  const manifestPath = join(packageDir, "manifest.json");
  let raw: string;
  try {
    await assertRealPath(manifestPath);
    if (!(await lstat(manifestPath)).isFile()) throw new Error();
    raw = await readFile(manifestPath, "utf8");
  } catch {
    throw new ValidationError(t("backend.backup.manifestMissing"));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError(t("backend.backup.manifestInvalidJson"));
  }
  const result = manifestSchema.safeParse(parsed);
  if (!result.success) throw new ValidationError(t("backend.backup.manifestMissingFields"));
  const m = result.data;
  assertSafePackageId(m.packageId);
  if (
    basename(m.backup.payloadFileName) !== m.backup.payloadFileName ||
    m.backup.payloadFileName === "." ||
    m.backup.payloadFileName === ".." ||
    m.backup.payloadFileName.includes("\\") ||
    m.backup.payloadFileName.includes("\0")
  ) {
    throw new ValidationError(t("backend.backup.payloadNameInvalid"));
  }
  return m;
}

export async function writeMigrationTarball(absoluteDir: string, tarAbsolute: string) {
  // Publish only the finished archive, even if tar times out or the disk fills.
  const privateDir = await mkdtemp(join(dirname(tarAbsolute), ".archive-"));
  try {
    const tarTemporary = join(privateDir, "package.tar.gz");
    await writeFile(tarTemporary, "", { flag: "wx", mode: 0o600 });
    await runFile(
      resolveLocalTarBinary(),
      ["-czf", tarTemporary, "-C", dirname(absoluteDir), basename(absoluteDir)],
      { timeout: 180_000, maxBuffer: 2 * 1024 * 1024 },
    );
    await chmod(tarTemporary, 0o600);
    await rename(tarTemporary, tarAbsolute);
  } finally {
    await rm(privateDir, { recursive: true, force: true });
  }
}
