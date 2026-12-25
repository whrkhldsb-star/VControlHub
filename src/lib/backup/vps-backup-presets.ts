/**
 * VPS remote backup presets.
 *
 * Each preset defines how to create a backup archive on a remote VPS.
 * The generated command writes a .tar.gz to a temporary path (using
 * mktemp -d) that is later SFTP-downloaded by the job worker.
 */

/** Preset identifier — also stored as VpsBackupRecord.backupType */
export type VpsBackupPresetType =
  | "nginx-config"
  | "mysql"
  | "postgres"
  | "docker-volumes"
  | "website-files"
  | "custom";

/** All valid preset types for validation */
export const VALID_PRESET_TYPES: readonly VpsBackupPresetType[] = [
  "nginx-config",
  "mysql",
  "postgres",
  "docker-volumes",
  "website-files",
  "custom",
] as const;

export function isVpsBackupPresetType(value: string): value is VpsBackupPresetType {
  return (VALID_PRESET_TYPES as readonly string[]).includes(value);
}

export interface BackupPreset {
  /** Human-readable label (i18n key prefix: `vpsBackup.preset.<type>`) */
  type: VpsBackupPresetType;
  /** Whether this preset requires custom paths */
  requiresPaths: boolean;
  /**
   * Build the remote shell command that creates a backup archive.
   *
   * @param remoteFilePath  Absolute path where the .tar.gz should be written
   * @param customPaths     User-specified paths (for "custom" type)
   * @returns               Shell command string
   */
  buildCommand: (remoteFilePath: string, customPaths?: string[]) => string;
  /** Description of what this preset backs up */
  description: string;
}

/* ── Preset definitions ──────────────────────────────────── */

const NGINX_CONFIG_PRESET: BackupPreset = {
  type: "nginx-config",
  requiresPaths: false,
  description: "Backs up /etc/nginx/ configuration directory",
  // Fail if /etc/nginx is missing or tar produces an empty archive.
  // Previous `|| true` marked empty tar.gz as COMPLETED (false success).
  buildCommand: (remoteFilePath) =>
    `set -euo pipefail; test -d /etc/nginx; tar czf '${remoteFilePath}' -C / etc/nginx; test -s '${remoteFilePath}'`,
};

const MYSQL_PRESET: BackupPreset = {
  type: "mysql",
  requiresPaths: false,
  description: "Dumps all MySQL databases via mysqldump",
  // pipefail + test -s: without these, a missing mysqldump still yields gzip
  // exit 0 and an empty-ish archive that can look COMPLETED (false success).
  buildCommand: (remoteFilePath) =>
    `set -euo pipefail; mysqldump --all-databases --single-transaction --routines --triggers | gzip > '${remoteFilePath}'; test -s '${remoteFilePath}'`,
};

const POSTGRES_PRESET: BackupPreset = {
  type: "postgres",
  requiresPaths: false,
  description: "Dumps all PostgreSQL databases via pg_dumpall",
  // The login user dumps first (a role of its own, PGUSER, ~/.pgpass). A
  // stock PostgreSQL lets only the "postgres" system user in over the local
  // socket, so for root (what most servers are managed as) that attempt ends
  // in `role "root" does not exist` and the preset never produced a backup;
  // root then dumps as that user. Any other login keeps its own error.
  buildCommand: (remoteFilePath) => {
    const compress = `gzip > '${remoteFilePath}'`;
    const asPostgres = [
      "if command -v runuser >/dev/null 2>&1;",
      `then (cd / && runuser -u postgres -- pg_dumpall) | ${compress};`,
      `else (cd / && su -s /bin/sh postgres -c pg_dumpall) | ${compress}; fi`,
    ].join(" ");
    return [
      "set -euo pipefail;",
      `if ! first_error=$( { pg_dumpall | ${compress}; } 2>&1 ); then`,
      `if [ "$(id -u)" = 0 ] && id -u postgres >/dev/null 2>&1; then ${asPostgres};`,
      `else printf '%s\\n' "$first_error" >&2; exit 1; fi;`,
      `fi; test -s '${remoteFilePath}'`,
    ].join(" ");
  },
};

const DOCKER_VOLUMES_PRESET: BackupPreset = {
  type: "docker-volumes",
  requiresPaths: false,
  description: "Backs up the Docker daemon's named volumes, with one tar member per volume",
  buildCommand: (remoteFilePath) => `set -euo pipefail
out=${shellQuote(remoteFilePath)}
work=$(mktemp -d); trap 'rm -rf -- "$work"' EXIT
cd "$work"; mkdir volumes
inventory() {
  docker volume ls -q | LC_ALL=C sort > names || return 1
  test -s names || return 1
  while IFS= read -r name; do
    [[ $name =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || return 1
    info=$(docker volume inspect --format '{{if .Mountpoint}}[{{json .Name}},{{json .Mountpoint}},{{json .Driver}},{{json .CreatedAt}}]{{end}}' "$name") || return 1
    test -n "$info" || return 1
    printf '%s\\n' "$info"
  done < names
}
inventory > inventory.jsonl
while IFS= read -r name; do
  # Mount by daemon identity: this activates plugin volumes too, even when
  # the reported Mountpoint is not directly accessible to the SSH account.
  docker run --rm --network none --mount "type=volume,src=$name,dst=/data,readonly,volume-nocopy" alpine tar cf - -C /data . > "volumes/$name.tar"
  tar tf "volumes/$name.tar" > /dev/null
done < names
inventory > after.jsonl; cmp inventory.jsonl after.jsonl
tar czf "$out" inventory.jsonl volumes
{ printf '%s\\n' inventory.jsonl volumes/; sed 's!^!volumes/!;s!$!.tar!' names; } | LC_ALL=C sort > expected
tar tzf "$out" | LC_ALL=C sort > actual; cmp expected actual; test -s "$out"
printf 'VCH_VOLUME_ARCHIVE_SHA256 '; sha256sum "$out" | cut -d' ' -f1`,
};

const WEBSITE_FILES_PRESET: BackupPreset = {
  type: "website-files",
  requiresPaths: false,
  description: "Backs up /var/www/ directory (common web root)",
  // Same false-success guard as nginx-config: do not swallow missing roots.
  buildCommand: (remoteFilePath) =>
    `set -euo pipefail; test -d /var/www; tar czf '${remoteFilePath}' -C / var/www; test -s '${remoteFilePath}'`,
};

const CUSTOM_PRESET: BackupPreset = {
  type: "custom",
  requiresPaths: true,
  description: "Backs up user-specified directories/files",
  buildCommand: (remoteFilePath, customPaths) => {
    const paths = (customPaths ?? []).map((p) => p.trim()).filter(Boolean);
    if (paths.length === 0) {
      throw new Error("Custom backup requires at least one path");
    }
    // Paths are quoted, not filtered: dropping the ones with shell
    // metacharacters (and stripping quotes from the rest) backed up fewer
    // paths than asked, or other ones, and still reported success.
    const invalid = invalidCustomBackupPaths(paths);
    if (invalid.length > 0) {
      throw new Error(`Custom backup paths are invalid: ${invalid.join(", ")}`);
    }

    // tar with explicit path list — each path is relative to /; "--" keeps
    // a member that starts with "-" from being read as an option.
    const pathArgs = paths.map((p) => shellQuote(p.replace(/^\/+/, ""))).join(" ");
    return `set -euo pipefail; tar czf '${remoteFilePath}' -C / -- ${pathArgs}; test -s '${remoteFilePath}'`;
  },
};

/**
 * Custom backup paths that cannot be backed up as given: a ".." segment, a
 * control character (NUL, newline), or nothing left once leading slashes
 * (paths are relative to /) are removed. Anything else is quoted as is.
 */
export function invalidCustomBackupPaths(paths: string[]): string[] {
  return paths.filter((path) => {
    const trimmed = path.trim();
    if (!trimmed.replace(/^\/+/, "")) return true;
    if ([...trimmed].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) return true;
    return trimmed.split("/").includes("..");
  });
}

/**
 * What a preset's artifact is. The mysql and postgres presets write a gzipped
 * SQL dump, not a tar archive; every backup used to be handed out as
 * `<type>-<id>.tar.gz`, and `tar xzf` on a database backup failed.
 */
export function vpsBackupArtifactExtension(backupType: string): "sql.gz" | "tar.gz" {
  return backupType === "mysql" || backupType === "postgres" ? "sql.gz" : "tar.gz";
}

/* ── Registry ────────────────────────────────────────────── */

export const BACKUP_PRESETS: Record<VpsBackupPresetType, BackupPreset> = {
  "nginx-config": NGINX_CONFIG_PRESET,
  mysql: MYSQL_PRESET,
  postgres: POSTGRES_PRESET,
  "docker-volumes": DOCKER_VOLUMES_PRESET,
  "website-files": WEBSITE_FILES_PRESET,
  custom: CUSTOM_PRESET,
};

/**
 * Get a preset by type string.
 * Returns undefined for invalid types.
 */
export function getPreset(type: string): BackupPreset | undefined {
  if (!isVpsBackupPresetType(type)) return undefined;
  return BACKUP_PRESETS[type];
}

/**
 * Build the remote backup command for a given preset type.
 *
 * @param type         Preset type
 * @param remoteFilePath  Absolute path on remote VPS for the archive
 * @param customPaths  User paths (only for "custom" type)
 * @returns            Shell command string
 * @throws             If preset is invalid or custom paths are empty
 */
export function buildRemoteBackupCommand(
  type: string,
  remoteFilePath: string,
  customPaths?: string[],
): string {
  const preset = getPreset(type);
  if (!preset) {
    throw new Error(`Unknown backup preset type: ${type}`);
  }
  // The archive (a whole database dump, say) waits in /tmp until it is
  // downloaded: created under the usual umask 022 it was readable by every
  // local user of the VPS. It is created private first; tar and the dump
  // redirections keep the mode of the file they truncate, also when the
  // docker-volumes container writes it.
  return `umask 077; : > '${remoteFilePath}'; ${preset.buildCommand(remoteFilePath, customPaths)}`;
}

/**
 * Generate a unique remote temp file path for the backup archive.
 * Format: /tmp/vch-backup-{timestamp}-{random}.tar.gz
 */
export function generateRemoteBackupPath(): string {
  const ts = Date.now();
  const rand = randomUUID().replace(/-/g, "").slice(0, 12);
  return `/tmp/vch-backup-${ts}-${rand}.tar.gz`;
}

/**
 * Build the cleanup command to remove the remote temp file.
 */
export function buildRemoteCleanupCommand(remoteFilePath: string): string {
  // Sanitize: only allow /tmp/ prefix + alphanumeric/dash/dot/slash
  const sanitized = remoteFilePath.replace(/[^a-zA-Z0-9/._-]/g, "");
  return `rm -f '${sanitized}' 2>/dev/null; true`;
}
import { randomUUID } from "node:crypto";

import { shellQuote } from "@/lib/shell-quote";
