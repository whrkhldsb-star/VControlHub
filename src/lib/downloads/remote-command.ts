import { shellQuote } from "@/lib/shell-quote";
import type { DownloadSourceResolution } from "@/lib/downloads/source-url";
import { enterDownloadTargetDirectory } from "./target-path";
import { isPlainDownloadName } from "./file-name";

export { shellQuote };

export function toRemoteChildPath(parentPath: string, childName: string): string {
  return `${parentPath.replace(/\/$/, "")}/${childName}`;
}

export function toScpTarget(username: string, host: string, remoteFilePath: string): string {
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${username}@${formattedHost}:${remoteFilePath}`;
}

export function safeTaskFileStem(taskId: string): string {
  return taskId.replace(/[^A-Za-z0-9_-]/g, "_");
}

// Every control-file access uses this pinned, owner/mode-verified descriptor.
export const DIRECT_CONTROL = "/proc/self/fd/9";
const pidFile = DIRECT_CONTROL + "/pid";
export const directExitFile = DIRECT_CONTROL + "/exit";

/** Old launchers wrote their status and inode receipt in sticky /tmp. Pin and
 * validate the files before reading; never use the old path for writes. */
export function legacyDownloadProbe(taskId: string, output: string) {
  const exit = `/tmp/app-dl-${safeTaskFileStem(taskId)}.pid.exit`;
  return [
    `legacy_exit=${shellQuote(exit)}`, 'legacy_pub="$legacy_exit.publish"',
    'safe_receipt() { [ ! -L "$1" ] && [ -f "$1" ] && exec 7<"$1" && [ ! -L "$1" ] && [ "$1" -ef /proc/self/fd/7 ] && [ -f /proc/self/fd/7 ] && [ "$(stat -Lc %u:%h /proc/self/fd/7)" = "$(id -u):1" ] && [ $((0$(stat -Lc %a /proc/self/fd/7) & 022)) -eq 0 ] && [ "$(stat -Lc %s /proc/self/fd/7)" -le 64 ]; }',
    'if [ -e "$legacy_pub" ] || [ -L "$legacy_pub" ]; then',
    `  if safe_receipt "$legacy_pub" && [ ! -L ${output} ] && [ -f ${output} ] && exec 3<${output} && [ ! -L ${output} ] && [ ${output} -ef /proc/self/fd/3 ] && [ "$(cat <&7)" = "$(stat -Lc %d:%i /proc/self/fd/3)" ]; then`,
    `    printf '%s\\n' LEGACY_COMPLETED "$(stat -Lc %s /proc/self/fd/3)"; else echo UNVERIFIED; fi; exit 0`,
    'elif [ -e "$legacy_exit" ] || [ -L "$legacy_exit" ]; then',
    '  if safe_receipt "$legacy_exit"; then case "$(cat <&7)" in 0|""|*[!0-9]*) echo UNVERIFIED;; *) echo FAILED;; esac; else echo UNVERIFIED; fi; exit 0',
    'fi',
  ].join("\n");
}
const cancelFile = DIRECT_CONTROL + "/cancel";

export function openLaunchDirectory(taskId: string, create: boolean) {
  const directory = shellQuote("/tmp/app-dl-" + safeTaskFileStem(taskId) + ".start");
  return [
    `launch_dir=${directory}`,
    create ? 'mkdir -m 700 -- "$launch_dir" 2>/dev/null || [ -d "$launch_dir" ] || exit 65'
      : '[ -e "$launch_dir" ] || { [ ! -L "$launch_dir" ] && exit 0; exit 1; }',
    '[ -d "$launch_dir" ] && [ ! -L "$launch_dir" ] && exec 9<"$launch_dir" && [ ! -L "$launch_dir" ] && [ -d /proc/self/fd/9 ] && [ "$launch_dir" -ef /proc/self/fd/9 ] || exit 65',
    '[ "$(stat -Lc %u:%a /proc/self/fd/9)" = "$(id -u):700" ] || exit 65',
  ].join("\n");
}

export function directLaunchProbeCommand(taskId: string) {
  return openLaunchDirectory(taskId, false) + '\nif [ -s /proc/self/fd/9/started ]; then cat -- /proc/self/fd/9/started; fi';
}

// The receipt identifies the staging inode before rename. A controller can
// recognize it after a crash between rename and writing the successful exit.
export function directPublishReceiptMatches(exitFile: string, output: string) {
  return `[ -f ${output} ] && [ ! -L ${output} ] && [ "$(stat -c '%d:%i' -- ${output})" = "$(cat ${shellQuote(exitFile + ".publish")} 2>/dev/null)" ]`;
}

type DirectDownloadCommandInput = {
  taskId: string;
  url: string;
  targetPath: string;
  basePath: string;
  physicalTargetDir: string;
  fileName?: string | null;
  sourceResolution: DownloadSourceResolution;
  /** The creator's storage limit for this file (per-file limit or what the quota has left); null: none. */
  maxBytes?: bigint | null;
  /** The task's speed limit in KB/s (the form offers it for every download); null: none. */
  maxSpeedKb?: number | null;
};

export function buildDirectDownloadCommand({
  taskId,
  url,
  targetPath,
  basePath,
  physicalTargetDir,
  fileName,
  sourceResolution,
  maxBytes = null,
  maxSpeedKb = null,
}: DirectDownloadCommandInput): string {
  const safeTaskId = safeTaskFileStem(taskId);
  const logFile = DIRECT_CONTROL + "/log";
  const exitFile = directExitFile;
  const name = fileName || new URL(url).pathname.split("/").pop() || "download";
  if (!isPlainDownloadName(name)) throw new Error("Invalid download file name");
  const resolvedAddress = sourceResolution.address.includes(":")
    ? `[${sourceResolution.address}]`
    : sourceResolution.address;
  const resolveEntry = sourceResolution.hostname === sourceResolution.address
    ? "" : `${sourceResolution.hostname}:${sourceResolution.port}:${resolvedAddress}`;

  // Retain only the response length. Headers can contain credentials.
  const lengthFilter = `awk 'BEGIN { IGNORECASE=0 } /^HTTP\\// { n="" } tolower($1)=="content-length:" { n=$2; sub(/\\r$/, "", n) } /^\\r?$/ && n ~ /^[0-9]+$/ { print n; fflush() }' >"$pid_file.total"`;
  const script = [
    "set +e",
    "umask 077",
    `download_url=${shellQuote(url)}`,
    `target_dir=${shellQuote(targetPath)}`,
    `output_path=${shellQuote("./" + name)}`,
    `log_file=${shellQuote(logFile)}`,
    `pid_file=${shellQuote(pidFile)}`,
    `exit_file=${shellQuote(exitFile)}`,
    `resolve_entry=${shellQuote(resolveEntry)}`,
    `max_bytes=${maxBytes === null ? "" : maxBytes.toString()}`,
    `limit_rate=${maxSpeedKb && Number.isInteger(maxSpeedKb) && maxSpeedKb > 0 ? `${maxSpeedKb}k` : ""}`,
    // The detached process persists its own identity, even if the controller
    // dies before it can store the SSH response in PostgreSQL.
    'echo $$ >/proc/self/fd/9/starting && mv -fT -- /proc/self/fd/9/starting /proc/self/fd/9/started || exit 1',
    'flock -u 9 || exit 1',
    'echo $$ >"$pid_file"',
    // A cancel that ran before this process existed left a tombstone: never
    // start the transfer (see buildDirectDownloadStopCommand).
    `cancel_file=${shellQuote(cancelFile)}`,
    'if [ -e "$cancel_file" ]; then rm -f "$pid_file"; exit 130; fi',
    `partial_suffix=${shellQuote(`.vch-${safeTaskId}.part`)}`,
    `stage_dir=${shellQuote(`./.vch-transfers-${safeTaskId}.part`)}`,
    'partial_path=/proc/self/fd/8/body',
    // Pin the staging inode before curl starts. Never reopen its pathname for writing.
    'transfer() {',
    '  [ "$(pwd -P)" = "$expected_dir" ] && [ "$(realpath -e -- "$target_dir")" = "$expected_dir" ] || return 1',
    '  [ ! -L "$output_path" ] && mkdir -m 700 -- "$stage_dir" || return 1',
    '  exec 8<"$stage_dir" && [ ! -L "$stage_dir" ] && [ "$stage_dir" -ef /proc/self/fd/8 ] && [ "$(stat -Lc %u:%a /proc/self/fd/8)" = "$(id -u):700" ] || return 1',
    '  stat -c "%d:%i" . >/proc/self/fd/9/parent && stat -Lc "%d:%i" /proc/self/fd/8 >/proc/self/fd/9/stage && printf "%s\\n" "$expected_dir" >/proc/self/fd/9/physical || return 1',
    '  set -C',
    '  exec 3>"$partial_path" || return 1',
    '  set +C',
    '  [ -f /proc/self/fd/3 ] || return 1',
    // Pin the public DNS result and fail on any redirect. A redirect target
    // has not passed the controller's DNS allowlist and may be an intranet IP.
    // --max-filesize stops a too-large file early when its size is announced.
    `  (exec -a "curl $partial_suffix" curl --dump-header >(${lengthFilter}) --fail --show-error -L --max-redirs 0 --proto =https,http --proto-redir =https,http \${max_bytes:+--max-filesize \"$max_bytes\"} \${limit_rate:+--limit-rate \"$limit_rate\"} \${resolve_entry:+--resolve \"$resolve_entry\"} -o - "$download_url" >&3 2>"$log_file") || return $?`,
    // Measure the open inode, even if somebody replaced the directory entry during transfer.
    '  if [ -n "$max_bytes" ] && [ "$(stat -Lc %s /proc/self/fd/3)" -gt "$max_bytes" ]; then echo "ERROR: the file is larger than the storage limit allows" >>"$log_file"; return 63; fi',
    '  [ "$(pwd -P)" = "$expected_dir" ] && [ "$(realpath -e -- "$target_dir")" = "$expected_dir" ] || return 1',
    '  [ ! -L "$output_path" ] && [ ! -L "$partial_path" ] && [ "$partial_path" -ef /proc/self/fd/3 ] || return 1',
    '  exec 4>>"$exit_file.lock" && flock -x 4 || return 1',
    '  [ ! -e "$cancel_file" ] || return 130',
    '  receipt=$(mktemp -- "$exit_file.publish.XXXXXX") || return 1',
    '  stat -Lc "%d:%i" /proc/self/fd/3 >"$receipt" && mv -fT -- "$receipt" "$exit_file.publish" || return 1',
    // Only the controller may rename the ready inode, under the storage path lock.
    '  return 0',
    '}',
    'transfer',
    'status=$?',
    'if [ "$status" != 0 ] && [ ! -L "$partial_path" ] && [ "$partial_path" -ef /proc/self/fd/3 ]; then rm -f -- "$partial_path"; fi',
    'if [ "$status" != 0 ] && [ "$stage_dir" -ef /proc/self/fd/8 ]; then rmdir -- "$stage_dir"; fi',
    'echo $status >"$exit_file.tmp" && mv -f -- "$exit_file.tmp" "$exit_file"',
    'rm -f "$pid_file" "$pid_file.total"',
    "exit $status",
  ].join("\n");

  return [
    // The script is bash; a host without it (Alpine) answered with an empty log
    // and a generic failure. Exit 127 names the cause (A5-14).
    "command -v bash >/dev/null 2>&1 || exit 127",
    "command -v flock >/dev/null 2>&1 || exit 65",
    openLaunchDirectory(taskId, true),
    "flock -x 9 || exit 65",
    "if [ -s /proc/self/fd/9/started ]; then cat -- /proc/self/fd/9/started; exit; fi",
    enterDownloadTargetDirectory(basePath, targetPath, physicalTargetDir),
    `nohup bash -lc ${shellQuote(script)} >/dev/null 2>&1 &`,
    // The child releases its inherited lock only after persisting its PID. Read that receipt before acknowledging dispatch.
    "exec 9>&-",
    openLaunchDirectory(taskId, false),
    "flock -w 10 -x 9 && cat -- /proc/self/fd/9/started",
  ].join("\n");
}

export type DirectDownloadStopState = "STOPPED" | "NOT_RUNNING" | "PUBLISHED";

// Pin the same parent and private staging directory the downloader recorded.
// Use a keyset of inode receipts rather than trusting a caller-writable path.
function enterDownloadParent(targetPath: string) {
  return [`target_dir=${shellQuote(targetPath)}`,
    'cd -P -- "$target_dir" && [ "$(pwd -P)" = "$(cat /proc/self/fd/9/physical)" ] && [ "$(stat -c %d:%i .)" = "$(cat /proc/self/fd/9/parent)" ] || exit 65'];
}

function enterStagedDownload(taskId: string) {
  return [
    `stage_dir=${shellQuote("./.vch-transfers-" + safeTaskFileStem(taskId) + ".part")}`,
    'exec 8<"$stage_dir" && [ ! -L "$stage_dir" ] && [ "$stage_dir" -ef /proc/self/fd/8 ] && [ "$(stat -Lc %u:%a /proc/self/fd/8)" = "$(id -u):700" ] && [ "$(stat -Lc %d:%i /proc/self/fd/8)" = "$(cat /proc/self/fd/9/stage)" ] || exit 65',
  ];
}

export function directStagePath(taskId: string, targetPath: string) {
  return toRemoteChildPath(targetPath, `.vch-transfers-${safeTaskFileStem(taskId)}.part/body`);
}

export function publishDirectDownloadCommand(taskId: string, targetPath: string, fileName: string) {
  if (!isPlainDownloadName(fileName)) throw new Error("Invalid download file name");
  const output = shellQuote("./" + fileName);
  return [openLaunchDirectory(taskId, false),
    'exec 4>>/proc/self/fd/9/exit.lock && flock -x 4 && [ ! -e /proc/self/fd/9/cancel ] || exit 65',
    ...enterDownloadParent(targetPath),
    `if ${directPublishReceiptMatches(directExitFile, output)}; then echo PUBLISHED; exit 0; fi`,
    ...enterStagedDownload(taskId),
    `[ ! -L ${output} ] && [ ! -d ${output} ] && [ ! -L /proc/self/fd/8/body ] && exec 3</proc/self/fd/8/body || exit 65`,
    '[ "$(stat -Lc %d:%i /proc/self/fd/3)" = "$(cat /proc/self/fd/9/exit.publish)" ] && [ /proc/self/fd/8/body -ef /proc/self/fd/3 ] && [ "$(realpath -e -- "$target_dir")" = "$(pwd -P)" ] || exit 65',
    `mv -fT -- /proc/self/fd/8/body ${output} && [ ! -L ${output} ] && [ ${output} -ef /proc/self/fd/3 ] || exit 65`,
    '[ ! "$stage_dir" -ef /proc/self/fd/8 ] || rmdir -- "$stage_dir"',
    'echo PUBLISHED',
  ].join("\n");
}

/**
 * Stop every process of one direct download and confirm none is left.
 *
 * `kill <pid>` of the detached `bash` alone is not enough: bash dies on
 * SIGTERM but its foreground curl is not signalled and keeps writing. The pid
 * marker is not needed either (and may be missing when the controller died
 * before storing it). Both processes carry the task-owned staging suffix
 * `.vch-<task>.part` in their command line (bash in its script, curl in argv[0]),
 * a task-unique identity that cannot match a process that merely reused a pid.
 * The pattern is assembled at runtime so this command's own shell never
 * matches it.
 *
 * Prints STOPPED or NOT_RUNNING and exits 0 only when no such process remains;
 * anything else (exit != 0) means the outcome is unconfirmed.
 */
export function buildDirectDownloadStopCommand(
  taskId: string,
  targetPath?: string | null,
  options: { cancel?: boolean; fileName?: string | null } = {},
): string {
  const safeTaskId = safeTaskFileStem(taskId);
  return [
    openLaunchDirectory(taskId, true),
    `id=${shellQuote(safeTaskId)}`,
    `target_dir=${shellQuote(targetPath ?? "")}`,
    // A user cancel first leaves a task-owned tombstone, then looks for
    // processes. A spawn already under way is visible to pgrep (the token is
    // in its command line from the start); one that starts afterwards sees the
    // tombstone and exits before curl. So a cancel reported as confirmed can
    // no longer race a worker that dies between spawning and recording the pid.
    `exec 4>>${shellQuote(directExitFile + ".lock")} && flock -x 4 || exit 5`,
    ...(targetPath && options.fileName && isPlainDownloadName(options.fileName)
      ? [`if ${directPublishReceiptMatches(directExitFile, shellQuote(toRemoteChildPath(targetPath, options.fileName)))}; then echo PUBLISHED; exit 0; fi`]
      : []),
    ...(options.cancel
      ? [`if ! : >${shellQuote(cancelFile)} 2>/dev/null; then echo NO_TOMBSTONE; exit 5; fi`]
      : []),
    'pat="\\.vch-$id\\.part"',
    "command -v pgrep >/dev/null 2>&1 && command -v pkill >/dev/null 2>&1 || { echo NO_PGREP; exit 3; }",
    // pgrep: 0 = match, 1 = none, anything else = cannot tell.
    'alive() { pgrep -f -- "$pat" >/dev/null 2>&1; rc=$?; [ "$rc" -le 1 ] || { echo PGREP_FAILED; exit 3; }; return "$rc"; }',
    "state=NOT_RUNNING",
    "if alive; then",
    "  state=STOPPED",
    '  pkill -TERM -f -- "$pat" 2>/dev/null',
    "  i=0",
    '  while [ "$i" -lt 25 ] && alive; do sleep 0.2 2>/dev/null || sleep 1; i=$((i + 1)); done',
    '  if alive; then pkill -KILL -f -- "$pat" 2>/dev/null; sleep 1; fi',
    "  if alive; then echo STILL_RUNNING; exit 4; fi",
    "fi",
    ...(targetPath ? ['if [ -s /proc/self/fd/9/stage ] && [ -d "$target_dir/.vch-transfers-$id.part" ]; then',
      ...enterDownloadParent(targetPath), ...enterStagedDownload(taskId), 'rm -f -- /proc/self/fd/8/body && rmdir -- "$stage_dir" || exit 65', 'fi'] : []),
    `rm -f -- ${shellQuote(pidFile)} ${shellQuote(directExitFile)} ${shellQuote(`${pidFile}.total`)}`,
    'echo "$state"',
  ].join("\n");
}

/** True only for a stop command result that confirms no download process is left. */
export function parseDirectDownloadStopResult(result: { stdout: string; exitCode?: number | null }): DirectDownloadStopState | null {
  if (result.exitCode !== 0) return null;
  const last = result.stdout.trim().split(/\r?\n/).pop();
  return last === "PUBLISHED" || last === "STOPPED" || last === "NOT_RUNNING" ? last : null;
}

export function getDirectDownloadLogCommand(taskId: string): string {
  return openLaunchDirectory(taskId, false) + "\ntail -5 -- /proc/self/fd/9/log 2>/dev/null";
}
