/**
 * What starts a backup and a restore: the argv the platform runs itself, and the same as a line for a person's shell.
 *
 * Both runners are Node programs, started with the Node this process runs on: nothing depends on `node` or `bash`
 * being on PATH.
 */
import { isAbsolute, join } from "node:path";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { backupDir } from "@/lib/runtime/data-dirs";
import { IS_WINDOWS } from "@/lib/runtime/platform-paths";
import { shellQuote } from "@/lib/shell-quote";
import type { BackupType } from "./service-types";
import { assertPortableBackupPath } from "./service-types";

export type BackupInvocation = { file: string; args: string[] };
export type RestoreComponent = "database" | "files" | "all";

/** Arguments of scripts/backup.mjs. `restoreSnapshot` also takes what a restore of files would overwrite. */
export function backupArguments(input: { type?: BackupType; restoreSnapshot?: boolean; outputPath: string }): string[] {
  return [
    "scripts/backup.mjs",
    ...(input.type === "FILES" ? ["--files"] : input.type === "FULL" ? ["--full"] : []),
    ...(input.restoreSnapshot ? ["--restore-snapshot"] : []),
    input.outputPath,
  ];
}

/** Arguments of scripts/restore.mjs: only a FULL backup leaves a choice of what is restored. */
export function restoreArguments(input: { type?: BackupType; component?: RestoreComponent; backupPath: string; appDir: string }): string[] {
  const mode = input.type === "FULL"
    ? ["full", input.backupPath, input.component ?? "all", input.appDir]
    : input.type === "FILES" ? ["files", input.backupPath, input.appDir] : ["database", input.backupPath];
  return ["scripts/restore.mjs", ...mode];
}

/** PowerShell literal arguments (including paths with spaces, quotes or dollar signs). */
export function formatPowerShellCommand(projectRoot: string, { file, args }: BackupInvocation, confirm = false) {
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  const environment = confirm ? "$env:CONFIRM_RESTORE='1'; $env:VCONTROLHUB_SERVICE_UNITS='none'; " : "";
  return `Set-Location -LiteralPath ${quote(projectRoot)} -ErrorAction Stop; ${environment}& ${[file, ...args].map(quote).join(" ")}`;
}

export function formatPosixCommand(projectRoot: string, { file, args }: BackupInvocation, confirm = false) {
  return `cd ${shellQuote(projectRoot)} && ${confirm ? "CONFIRM_RESTORE=1 " : ""}${[file, ...args].map(shellQuote).join(" ")}`;
}

const formatCommand = (projectRoot: string, args: string[], confirm = false) =>
  (IS_WINDOWS ? formatPowerShellCommand : formatPosixCommand)(projectRoot, { file: process.execPath, args }, confirm);

export function buildRestoreVerificationCommand(projectRoot: string) {
  return formatCommand(projectRoot, ["scripts/lib/check-restored-services.mjs"]);
}

export function buildPortableBackupCommand(input: { projectRoot: string; outputPath: string; type?: BackupType; restoreSnapshot?: boolean }) {
  // Absolute, under BACKUP_DIR: a relative path is resolved by
  // scripts/backup.mjs against the app directory, which is not where the
  // application lists, retains or uploads backups from.
  const outputPath = join(backupDir(input.projectRoot), assertPortableBackupPath(input.outputPath));
  return formatCommand(input.projectRoot, backupArguments({ ...input, outputPath }));
}

export function buildBackupRestoreCommand(input: {
  projectRoot: string;
  /** Portable path relative to the directory the command runs in. */
  backupPath: string;
  /**
   * The archive's absolute location, resolved by the server from a validated
   * record (BACKUP_DIR may lie outside the app directory). Used instead of
   * `backupPath` when given.
   */
  resolvedBackupPath?: string;
  type?: BackupType;
  component?: RestoreComponent;
  /** Prefix CONFIRM_RESTORE=1 — for the runbook an operator runs offline. */
  confirm?: boolean;
}) {
  const portable = assertPortableBackupPath(input.backupPath);
  if (input.resolvedBackupPath !== undefined && !isAbsolute(input.resolvedBackupPath)) {
    throw new ValidationError(t("backend.backup.pathNotPortable"));
  }
  return formatCommand(input.projectRoot, restoreArguments({
    type: input.type, component: input.component, backupPath: input.resolvedBackupPath ?? portable, appDir: input.projectRoot,
  }), input.confirm === true);
}
