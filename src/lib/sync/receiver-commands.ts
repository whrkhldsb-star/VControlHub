import { PROTECTED_DELETE_TARGETS } from "./bidirectional";
import { describeMirrorDirectory, MIRROR_ROSTER_BYTES, MIRROR_ROSTER_END } from "./mirror-directories";
import { shellQuote } from "@/lib/shell-quote";
import { type MirrorProof, safeFileStem } from "./ssh-transport";

/** A per-leg remote directory, created exclusively for this run and shared by all its receiving phases. */
export function syncReceiverLeasePath(legId: string) {
  return `/tmp/app-sync-receiver-${safeFileStem(legId)}`;
}

export function createSyncReceiverLease(path: string) {
  const dir = shellQuote(path);
  return `command -v flock >/dev/null || { echo "Sync requires flock on the receiver" >&2; exit 1; }
umask 077 && mkdir -- ${dir} || exit 1
if (exec 8<${dir} && flock -x -n 8 && [ -d /proc/self/fd/8 ] && command -v stat >/dev/null && command -v id >/dev/null && [ "$(stat -Lc %u /proc/self/fd/8)" = "$(id -u)" ]); then : > ${dir}/active
else rmdir -- ${dir}; echo "Cannot lock sync receiver directory" >&2; exit 1; fi`;
}

/** A quiet receiver can survive SSH channel closure. Keep a shell holding fd 8 until its child exits. */
export function holdSyncReceiverLease(path: string) {
  const dir = shellQuote(path);
  return `[ ! -L ${dir} ] && [ -d ${dir} ] || exit 1; exec 8<${dir} || exit 1; flock -x -n 8 && [ -f /proc/self/fd/8/active ] || exit 1`;
}

/** Revocation blocks future phases. Only an exclusive lock proves prior writers have finished. */
export function retireSyncReceiverLease(path: string) {
  const dir = shellQuote(path);
  return `if [ -e ${dir} ] || [ -L ${dir} ]; then
  [ ! -L ${dir} ] && [ -d ${dir} ] || exit 1
  exec 8<${dir} || exit 1
  [ "$(stat -Lc %u /proc/self/fd/8)" = "$(id -u)" ] && rm -f -- /proc/self/fd/8/active && flock -x -n 8 && rm -f -- /proc/self/fd/8/stage-id && rmdir -- ${dir} || exit 1
  exec 8<&-
fi`;
}

/** Compare the resolved directory with the actual protected directory objects on this host. */
export function checkPhysicalDeleteTarget(directory: string) {
  return [
    `vch_dest=${shellQuote(directory)}`,
    `for vch_system in ${[...PROTECTED_DELETE_TARGETS].map(shellQuote).join(" ")}; do`,
    '  [ ! "$vch_dest" -ef "$vch_system" ] || exit 1',
    "done",
  ].join("\n");
}

export function syncSourceDirectory(source: string) {
  return source.replace(/\/+$/, "") || (source.startsWith("/") ? "/" : ".");
}

/** Pin cwd before opening files. An ancestor replaced by a link after SFTP realpath must fail here. */
export function enterPhysicalDirectory(path: string, identity?: string, deletes = false): string {
  const enter = `cd -P -- ${shellQuote(path)} && [ "$(pwd -P)" = ${shellQuote(path)} ] || exit 1`;
  return [enter, ...(identity ? [`[ "$(stat -Lc '%d:%i' .)" = ${shellQuote(identity)} ] || exit 1`] : []),
    ...(deletes ? [checkPhysicalDeleteTarget(".")] : [])].join("\n");
}

/** Capped before sorting/transfer. The sentinel also detects a failed traversal or truncated output. */
function sortedMirrorRoster(skipStage?: string, fields = "%y:%D:%i:%s:%T@:%C@") {
  const omit = skipStage ? `-path ${shellQuote("./" + skipStage)} -prune -o ` : "";
  return `{ LC_ALL=C find . -mindepth 1 ${omit}-printf '${fields} %P\\0' && printf '${MIRROR_ROSTER_END}\\0'; } | head -c ${MIRROR_ROSTER_BYTES + 1} | LC_ALL=C sort -z`;
}

export function buildMirrorRosterCommand(path: string, identity: string) {
  return `${enterPhysicalDirectory(path, identity)}\n${sortedMirrorRoster()} | base64 -w 0`;
}

export function guardRoster(expected?: string, skipStage?: string, fields?: string) {
  return expected ? `[ "$(${sortedMirrorRoster(skipStage, fields)} | sha256sum | cut -d ' ' -f 1)" = ${shellQuote(expected)} ] || { echo 'Mirror inventory changed; review the deletion preview again.' >&2; exit 1; }\n` : "";
}

/** Create missing components from their checked parent cwd, never through a symlink. */
export function preparePhysicalDirectory(path: string): string {
  const parts = path.split("/").filter(Boolean).map(shellQuote).join(" ");
  return [
    "cd / || exit 1", "vch_expected=",
    `for vch_part in ${parts}; do`,
    '  vch_expected="$vch_expected/$vch_part"',
    '  [ -d "./$vch_part" ] || mkdir -- "./$vch_part" || exit 1',
    '  cd -P -- "./$vch_part" && [ "$(pwd -P)" = "$vch_expected" ] || exit 1',
    "done",
  ].join("\n");
}

const TAR_STAGE_PREFIX = ".vch-sync-stage-";
const TAR_PREV_PREFIX = ".vch-sync-prev-";

/**
 * Mirror commit, run on the target inside the target directory. The current
 * entries are moved aside into PREV (not deleted), the staged entries moved in,
 * and only then is PREV removed. A failing move puts the old entries back. If
 * the commit is killed outright (dropped SSH session), PREV survives with the
 * old data and the next run refuses to commit until an operator has looked at
 * it. Other jobs' stage/prev directories are never touched. `find -exec … {} +`
 * through `sh -c` is used because `-exec … \;` swallows a failed mv.
 */
function buildMirrorCommitScript(stage: string, prev: string, displacedRoster?: string): string {
  const moveInto = (destination: string) => `-exec sh -c 'mv -f -- "$@" "$0"' ${destination} {} +`;
  const ledger = stage + ".ledger";
  const tree = stage + "/tree";
  const basename = '${f##*/}';
  // Record each staged inode. Rollback leaves a conflicting name and the
  // displaced originals for recovery if another writer now owns the name.
  const remember = `find ${tree} -mindepth 1 -maxdepth 1 -exec sh -c 'for f do n="${basename}"; stat -c "%d:%i:%s:%y" -- "$f" > "$0/$n" || exit 1; done' ${ledger} {} +`;
  const rollback = `find ${ledger} -mindepth 1 -maxdepth 1 -exec sh -c 'for f do n="./${basename}"; [ -e "$n" ] || [ -L "$n" ] || continue; [ "$(stat -c "%d:%i:%s:%y" -- "$n")" = "$(cat -- "$f")" ] || exit 1; rm -rf -- "$n" || exit 1; done' sh {} +`;
  const ownEntries = `find . -mindepth 1 -maxdepth 1 ! -name '${TAR_STAGE_PREFIX}*' ! -name '${TAR_PREV_PREFIX}*'`;
  const moveWithoutClobber = `-exec sh -c 'for f do mv -nT -- "$f" "./${basename}" && [ ! -e "$f" ] && [ ! -L "$f" ] || exit 1; done' sh {} +`;
  return [
    `if [ -n "$(find . -mindepth 1 -maxdepth 1 -name '${TAR_PREV_PREFIX}*' -print -quit)" ]; then echo "an earlier tar sync commit into this target was interrupted; the entries it replaced are kept in "${prev}". Restore or remove that directory, then retry." >&2; exit 1; fi`,
    `if [ -n "$(find ${tree} -mindepth 1 -maxdepth 1 -name '.vch-sync-*' -print -quit)" ]; then exit 1; fi`,
    `mkdir -- ${prev} ${ledger} && ${remember} || exit 1`,
    `vch_restore_prev() { find ${prev} -mindepth 1 -maxdepth 1 ${moveWithoutClobber} && rmdir -- ${prev}; }`,
    `if ! ${ownEntries} ${moveInto(prev)}; then vch_restore_prev; echo "tar sync commit failed while setting the current entries aside; target restored" >&2; exit 1; fi`,
    // A writer between the last roster check and mv must not lose its file. Check what
    // was actually displaced, and never overwrite a name that appeared after that move.
    `( cd -- ${prev} || exit 1\n${guardRoster(displacedRoster, undefined, "%y:%D:%i:%s:%T@")} ) || { vch_restore_prev && rm -rf -- ${ledger} ${stage}; exit 1; }`,
    `if ! find ${tree} -mindepth 1 -maxdepth 1 ${moveWithoutClobber}; then ${rollback} && vch_restore_prev && rm -rf -- ${ledger} ${stage} || exit 1; echo "mirror commit failed while moving the new entries in; target restored" >&2; exit 1; fi`,
    `rmdir -- ${tree} ${stage} && rm -rf -- ${prev} ${ledger}`,
  ].join("\n");
}

/**
 * The target half of the tar fallback, in three checked phases so a failure
 * can never be reported as success or leave the target half-replaced:
 *
 *   1. `prepare`: enter this run's empty tree. A mirror uses it for rsync too;
 *      `receive` extracts a tar stream there;
 *   2. `commit`, only when the transfer succeeded: verify what actually arrived
 *      and the live target roster. Mirror replaces; a non-deleting tar overlays;
 *   3. `abort` otherwise: drop the stage, target untouched.
 *
 * The stage lives inside the target so the commit is a same-filesystem move.
 * It costs up to one extra copy of the data on the target until committed.
 * Merge mode overlays with `cp -a`; an interrupted overlay can leave the file
 * being copied incomplete (as the former direct extraction could), but never
 * removes anything. In one-time key mode these scripts are fixed by the hub
 * inside the gate and the source only names the phase; in credential mode the
 * source sends them as the remote command.
 */
export function buildStagingScripts(input: MirrorProof & { targetPath: string; deleteOrphans: boolean; jobId?: string; confined?: boolean; targetIdentity?: string; receiverLease?: string }, mode: "tar" | "rsync") {
  const pin = (input.confined ? enterPhysicalDirectory(input.targetPath, input.targetIdentity, input.deleteOrphans)
    : `cd -P -- ${shellQuote(input.targetPath)} || exit 1`) + "\n";
  const stem = safeFileStem(input.jobId ?? "sync");
  const stageName = `${TAR_STAGE_PREFIX}${stem}`;
  const prevName = `${TAR_PREV_PREFIX}${stem}`;
  const stage = shellQuote(`./${stageName}`);
  // A merge overlays existing directories. Refuse links anywhere in that tree, including the
  // stage, before cp opens its destination. Replacing a hard-linked file must unlink it first.
  const stageCwd = `cd -P -- ${stage}/tree` + (input.confined ? ` && [ "$(pwd -P)" = ${shellQuote(`${input.targetPath.replace(/\/+$/, "")}/${stageName}/tree`)} ]` : "") + " || exit 1";
  const publish = input.confined && mode === "tar"
    ? 'vch_link=$(find . -type l -print -quit) && [ -z "$vch_link" ] || exit 1\n'
    : "";
  // Measure the extracted regular files before publication. Only numbers cross SSH.
  const measure = [
    "{ find . -type f -exec stat -c %s -- {} + && echo done; }",
    `LC_ALL=C awk '$0 == "done" {done=1; next} {n++; b+=$1} END {if (!done) exit 1; printf "Number of files: %.0f\\nNumber of regular files transferred: %.0f\\nTotal transferred file size: %.0f\\n", n, n, b}'`,
  ].join(" | ");
  const stageId = `stat -Lc '%d:%i' -- ${stage}`;
  const ownStage = `[ -d ${stage} ] && [ ! -L ${stage} ]` + (input.receiverLease ? ` && vch_id=$(cat /proc/self/fd/8/stage-id) && [ -n "$vch_id" ] && [ "$(${stageId})" = "$vch_id" ]` : "");
  const prev = shellQuote(`./${prevName}`);
  const discard = `if ${ownStage} && [ ! -e ${prev} ] && [ ! -e ${stage}.ledger ]; then rm -rf -- ${stage}; fi`;
  const prepare = `${pin}${guardRoster(input.targetRoster)}umask 077 && mkdir -- ${stage} || exit 1\n` +
    (input.receiverLease ? `${stageId} > /proc/self/fd/8/stage-id || exit 1\n` : "") + `mkdir -- ${stage}/tree || exit 1\n${stageCwd}`;
  const proof = input.deleteOrphans && (!input.sourceManifest || !input.targetRoster || !input.displacedRoster) ? "exit 1\n" : guardRoster(input.sourceManifest, undefined, "%y");
  const check = `( ${stageCwd}\n${mode === "tar" ? `${measure} || exit 1\n` : ""}${proof}: ) || exit 1\n`;
  const apply = input.deleteOrphans ? buildMirrorCommitScript(stage, prev, input.displacedRoster)
    : `cp -a ${input.confined ? "--remove-destination " : ""}-- ${stage}/tree/. ./ && rm -rf -- ${stage}`;
  return { prepare, receive: `${prepare}\ntar xf -`, abort: pin + discard,
    commit: `${pin}${ownStage} || exit 1\n(\n${publish}${check}${guardRoster(input.targetRoster, stageName)}${apply}\n) || { ${discard}; exit 1; }` };
}

export type SyncSourceState = "ready" | "empty" | "missing" | "unreadable";

const SOURCE_PROBE_MARKER = "VCH_SYNC_SOURCE=";

/**
 * Inspect the source directory without creating it. A missing source must not
 * be "fixed" with mkdir -p: an empty source mirrored with orphan deletion
 * empties the target.
 */
export function buildSyncSourceProbeCommand(sourcePath: string, mirror = false): string {
  const source = shellQuote(syncSourceDirectory(sourcePath));
  const inspected = mirror ? "." : source;
  return [
    `if [ ! -d ${source} ]; then echo '${SOURCE_PROBE_MARKER}missing'`,
    `elif [ ! -r ${source} ] || [ ! -x ${source} ]; then echo '${SOURCE_PROBE_MARKER}unreadable'`,
    "else",
    ...(mirror ? [enterPhysicalDirectory(sourcePath)] : []),
    `if [ -z "$(ls -A ${inspected} 2>/dev/null | head -n 1)" ]; then echo '${SOURCE_PROBE_MARKER}empty'`,
    `else echo '${SOURCE_PROBE_MARKER}ready'; fi`,
    ...(mirror ? [describeMirrorDirectory] : []),
    "fi",
  ].join("\n");
}

export function parseSyncSourceProbe(output: string): SyncSourceState | null {
  const match = output.match(/VCH_SYNC_SOURCE=(ready|empty|missing|unreadable)/);
  return match ? (match[1] as SyncSourceState) : null;
}

/**
 * Create the target and report whether it already holds entries. A run that deletes there (`mirror`) refuses a
 * system directory as it resolved; `describe` identifies the directory for its inventory (every deleting run, and
 * a preview of any one-way job).
 */
export function buildSyncTargetPrepareCommand(targetPath: string, confined = false, mirror = false, inspectOnly = false, describe = mirror): string {
  if (confined) return [
    ...(inspectOnly ? [`if [ ! -e ${shellQuote(targetPath)} ] && [ ! -L ${shellQuote(targetPath)} ]; then echo VCH_SYNC_TARGET=missing; exit 0; fi`, enterPhysicalDirectory(targetPath)] : [preparePhysicalDirectory(targetPath)]),
    'if [ -z "$(ls -A . | head -n 1)" ]; then echo VCH_SYNC_TARGET=empty; else echo VCH_SYNC_TARGET=nonempty; fi',
    ...(mirror ? [checkPhysicalDeleteTarget(".")] : []),
    ...(describe ? [describeMirrorDirectory] : []),
  ].join("\n");
  const target = shellQuote(targetPath);
  return `mkdir -p -- ${target} && if [ -z "$(ls -A ${target} 2>/dev/null | head -n 1)" ]; then echo VCH_SYNC_TARGET=empty; else echo VCH_SYNC_TARGET=nonempty; fi`;
}
