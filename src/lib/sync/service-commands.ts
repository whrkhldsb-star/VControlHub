/**
 * Sync service — pure command construction.
 *
 * Builds the rsync / tar over SSH command strings that run on the SOURCE host,
 * in either login mode (`./target-auth`): "credential", the original way, where
 * the source uses the target's own key or password and names the target path
 * itself; or "one-time-key", where the source uses a key made for the run and
 * the gate script that key is pinned to on the TARGET host decides where data
 * goes (see `./one-time-key`). No I/O, no prisma — the runtime lives in
 * `./service-runtime`.
 * Re-exports `shellQuote` for callers that need a stable import path.
 */

import { isIP } from "node:net";
import { shellQuote } from "@/lib/shell-quote";
import {
  type MirrorProof,
  type OneTimeKeyTransport,
  type SyncTransportInput,
  type RsyncCommandInput,
  type TarSyncCommandInput,
  buildRsyncTargetAddress,
  buildSshTargetAddress,
  shellDoubleQuote,
  assertUnquotedTransportPath,
  buildSshTransport,
  withCredentialCleanup,
} from "./ssh-transport";
import {
  holdSyncReceiverLease,
  syncSourceDirectory,
  enterPhysicalDirectory,
  guardRoster,
  buildStagingScripts,
} from "./receiver-commands";

export { safeFileStem, getSyncTempKeyPath } from "./ssh-transport";
export {
  syncReceiverLeasePath,
  createSyncReceiverLease,
  retireSyncReceiverLease,
  checkPhysicalDeleteTarget,
  syncSourceDirectory,
  buildMirrorRosterCommand,
  preparePhysicalDirectory,
  type SyncSourceState,
  buildSyncSourceProbeCommand,
  parseSyncSourceProbe,
  buildSyncTargetPrepareCommand,
} from "./receiver-commands";

/**
 * One-time key mode: the remote side is the gate ({@link buildSyncGateScript}):
 * it runs `rsync --server` into the directory the hub fixed when it installed
 * the key and ignores whatever path the source names, so only a placeholder is
 * sent. Without `-s` the remote command line is the only place rsync puts its
 * options, which is where the gate checks them (with `-s` they would arrive
 * through the data stream instead, so the gate refuses it); unsetting
 * RSYNC_PROTECT_ARGS keeps the source host's environment from turning it on.
 *
 * Credential mode (the original): the source names the target path. `-s`
 * (--protect-args) sends it through rsync's own protocol stream instead of the
 * target host's login shell. Without it an rsync older than 3.2.4 on the source
 * host hands `user@host:/path` to the remote shell unescaped, so a job's
 * targetPath could carry `;`/`$()` and run commands on the target as the sync
 * user. shellQuote only protects the source shell.
 */
export function buildRsyncCommand(input: RsyncCommandInput): string {
  const { transport, envSetup } = buildSshTransport(input, assertUnquotedTransportPath);
  const address = buildRsyncTargetAddress(input.targetUser, input.targetHost);
  // `--` ends the options, and a relative source gets "./": otherwise a path that begins with "-" is an option and one
  // holding "host:" is another machine. Saving a job checks its paths too; the command guards itself at the point of
  // use because it runs whatever the stored job holds (saved before that check existed, or imported).
  const source = syncSourceDirectory(input.sourcePath);
  const sourceArg = input.confined ? "./" : shellQuote(source === "/" ? "/" : `${source.startsWith("/") ? source : `./${source}`}/`);
  // Only the guarded publication removes or replaces live entries. rsync always receives
  // a deleting mirror into an empty, private directory, even with the target's own credential.
  const mirror = input.flags.includes("--delete");
  const flags = input.flags.filter(flag => flag !== "--delete").join(" ");
  const scripts = mirror && input.auth === "credential" ? buildStagingScripts({ ...input, deleteOrphans: true }, "rsync") : null;
  let receiver = "";
  if (input.auth === "credential" && (mirror || input.confined || input.receiverLease)) {
    const run = [
      ...(input.receiverLease ? [holdSyncReceiverLease(input.receiverLease)] : []),
      ...(scripts ? [scripts.prepare] : input.confined ? [enterPhysicalDirectory(input.targetPath, input.targetIdentity)] : []),
      'rsync "$@"', "exit $?",
    ].join("\n");
    receiver = ` --rsync-path=${shellQuote(`sh -c ${shellQuote(run)} vch-sync-receiver`)}`;
  }
  const transfer = input.auth === "one-time-key"
    ? `unset RSYNC_PROTECT_ARGS; rsync ${flags} -e ${shellDoubleQuote(transport)} -- ${sourceArg} ${shellQuote(`${address}:.`)} 2>&1`
    : `${envSetup ? `${envSetup} && ` : ""}rsync ${flags} -s -e ${shellDoubleQuote(transport)}${receiver} -- ${sourceArg} ${shellQuote(`${address}:${mirror || input.confined ? "." : input.targetPath.replace(/\/$/, "")}/`)} 2>&1`;
  const remote = remotePhase(input);
  const command = mirror ? `${transfer} || { vch_status=$?; ${remote(SYNC_GATE_RSYNC_ABORT, scripts?.abort)}; exit "$vch_status"; }\n${remote(SYNC_GATE_RSYNC_COMMIT, scripts?.commit)} 2>&1` : transfer;
  return withCredentialCleanup(input.confined ? `${enterPhysicalDirectory(input.sourcePath, input.sourceIdentity)}\n${guardRoster(input.sourceRoster)}${command}` : command, input);
}

/** What the source sends; the gate maps each to a fixed script or check. */
export const SYNC_GATE_HELLO = "vch-sync hello";
const SYNC_GATE_TAR_RECEIVE = "vch-sync tar-receive";
const SYNC_GATE_TAR_COMMIT = "vch-sync tar-commit";
const SYNC_GATE_TAR_ABORT = "vch-sync tar-abort";
const SYNC_GATE_RSYNC_COMMIT = "vch-sync rsync-commit";
const SYNC_GATE_RSYNC_ABORT = "vch-sync rsync-abort";

function remotePhase(input: SyncTransportInput) {
  const { transport } = buildSshTransport(input, shellQuote);
  const address = shellQuote(buildSshTargetAddress(input.targetUser, input.targetHost));
  return (phase: string, script?: string) => {
    const guarded = script && input.receiverLease ? `${holdSyncReceiverLease(input.receiverLease)}\n${script}\nexit $?` : script;
    return `${transport} ${address} ${shellQuote(guarded ?? phase)}`;
  };
}

/**
 * tar fallback, source side. The source tar's status is carried out of the
 * pipeline through a temp file (a pipeline reports only its last command);
 * see {@link buildStagingScripts} for what each phase does on the target.
 */
export function buildTarSyncCommand(input: TarSyncCommandInput): string {
  const { envSetup } = buildSshTransport(input, shellQuote);
  const scripts = input.auth === "credential"
    ? buildStagingScripts(input, "tar")
    : null;
  // One-time key: name the phase, the gate runs its own copy. Credential: send the script.
  const remote = remotePhase(input);
  const command = [
    // The password must reach every ssh below, so export it once instead of
    // prefixing one command.
    ...(envSetup ? [envSetup] : []),
    `vch_tar_status=$(mktemp "\${TMPDIR:-/tmp}/vch-sync-tar.XXXXXX") || exit 1`,
    `{ tar cf - -C ${shellQuote(input.confined ? "." : input.sourcePath)} .; echo "$?" > "$vch_tar_status"; } | ${remote(SYNC_GATE_TAR_RECEIVE, scripts?.receive)} 2>&1`,
    `vch_receive_status=$?`,
    `vch_source_status=$(cat "$vch_tar_status" 2>/dev/null); rm -f -- "$vch_tar_status"`,
    `if [ "$vch_source_status" != 0 ] || [ "$vch_receive_status" -ne 0 ]; then`,
    `  echo "tar sync aborted: source tar exit \${vch_source_status:-unknown}, target receive exit $vch_receive_status; target left unchanged" >&2`,
    `  ${remote(SYNC_GATE_TAR_ABORT, scripts?.abort)} >/dev/null 2>&1`,
    `  exit 1`,
    `fi`,
    `${remote(SYNC_GATE_TAR_COMMIT, scripts?.commit)} 2>&1`,
  ].join("\n");
  return withCredentialCleanup(input.confined ? `${enterPhysicalDirectory(input.sourcePath, input.sourceIdentity)}\n${guardRoster(input.sourceRoster)}${command}` : command, input);
}

/**
 * Run from the source with the one-time key before the transfer: proves the
 * target accepts the key and runs the gate, and reports the address the
 * target sees the source connect from (pinned with `from=` afterwards).
 */
export function buildSyncPeerProbeCommand(input: OneTimeKeyTransport): string {
  const { transport } = buildSshTransport(input, shellQuote);
  return `${transport} -o ConnectTimeout=20 ${shellQuote(buildSshTargetAddress(input.targetUser, input.targetHost))} ${shellQuote(SYNC_GATE_HELLO)} 2>&1`;
}

/**
 * `undefined`: the gate did not answer (the key was refused, or something
 * other than the gate ran). `null`: it answered without a usable address.
 */
export function parseSyncPeerProbe(output: string): string | null | undefined {
  const match = /^VCH_SYNC_PEER=(\S*)\s*$/m.exec(output);
  if (!match) return undefined;
  return isIP(match[1]!) ? match[1]! : null;
}

/* ── Gate on the target ───────────────────────────────────── */

export type SyncGateInput = MirrorProof & {
  receiverLease?: string;
  targetIdentity?: string;
  confined?: boolean;
  /** rsync receiver, or the tar fallback's receive/commit/abort phases. */
  mode: "rsync" | "tar";
  /** The only directory the key may write into. */
  targetPath: string;
  /** MIRROR / delete-orphans: enable guarded replacement of the receiver's entries. */
  allowDelete: boolean;
  /** Names the tar fallback's stage/prev directories. */
  jobId?: string;
};

/**
 * The letters `rsync --server` may get in its short-option cluster: exactly
 * what rsyncFlagsForJob can produce (-a → rlptgoD, -v, -u for bidirectional,
 * -z for compression). Everything after an `e` in the cluster is rsync's
 * capability string, not options. Notably absent: `s` (protect-args, which
 * would bring further options through the data stream) and `K` (follow
 * symlinked directories on the receiver).
 */
const GATE_RSYNC_SHORT_FLAGS = "vrlptgoDuz";

/**
 * The forced command of a run's one-time key on the target (`./one-time-key`
 * embeds it in the authorized_keys line). It allows:
 *
 *   - `vch-sync hello`: prints the address the connection came from;
 *   - rsync mode: `rsync --server` as a receiver only (no `--sender`), with
 *     each option checked. Mirror receives into a private stage; only the fixed
 *     commit phase may replace the target. The key never accepts `--delete*`;
 *   - tar mode: the three fixed phases of {@link buildStagingScripts}.
 *
 * Anything else, an interactive login included, exits 126. The command line
 * the source sent is split into words but never evaluated.
 */
export function buildSyncGateScript(input: SyncGateInput): string {
  const lines = [
    "# VControlHub one-time sync key: the only commands this key may run here.",
    "set -f",
    `vch_refuse() { printf 'vch-sync gate: refused %s\\n' "$1" >&2; exit 126; }`,
  ];
  if (input.receiverLease) lines.push(holdSyncReceiverLease(input.receiverLease));
  const cases = [`  ${shellQuote(SYNC_GATE_HELLO)}) printf 'VCH_SYNC_PEER=%s\\n' "\${SSH_CLIENT%% *}"; exit 0 ;;`];
  const tar = input.mode === "tar";
  const scripts = tar || input.allowDelete ? buildStagingScripts({ ...input, deleteOrphans: input.allowDelete }, input.mode) : null;
  if (scripts) {
    const phases: [string, string, string][] = [["vch_commit", tar ? SYNC_GATE_TAR_COMMIT : SYNC_GATE_RSYNC_COMMIT, scripts.commit],
      ["vch_abort", tar ? SYNC_GATE_TAR_ABORT : SYNC_GATE_RSYNC_ABORT, scripts.abort]];
    if (tar) phases.push(["vch_receive", SYNC_GATE_TAR_RECEIVE, scripts.receive]);
    for (const [name, phase, body] of phases) {
      lines.push(`${name}() {`, body, "}");
      cases.push(`  ${shellQuote(phase)}) ${name}; exit ;;`);
    }
  }
  if (!tar) cases.push("  'rsync --server '*) ;;");
  lines.push(
    "case ${SSH_ORIGINAL_COMMAND-} in",
    ...cases,
    `  *) vch_refuse "\${SSH_ORIGINAL_COMMAND:-an interactive login}" ;;`,
    "esac",
  );
  if (!tar) lines.push(...buildRsyncReceiverGate(input, scripts?.prepare));
  return `${lines.join("\n")}\n`;
}

function buildRsyncReceiverGate(input: SyncGateInput, prepare?: string): string[] {
  const target = input.targetPath.replace(/\/+$/, "");
  return [
    "set -- $SSH_ORIGINAL_COMMAND",
    "shift 2",
    "vch_opts=",
    "vch_dot=",
    `for vch_arg in "$@"; do`,
    "  case $vch_arg in",
    "    .) vch_dot=1; break ;;",
    `    --timeout=*) case \${vch_arg#--timeout=} in ''|*[!0-9]*) vch_refuse "$vch_arg" ;; esac ;;`,
    "    --stats|--partial) ;;",
    `    --*) vch_refuse "$vch_arg" ;;`,
    "    -*)",
    "      vch_flags=${vch_arg%%e*}",
    `      vch_caps=\${vch_arg#"$vch_flags"}`,
    `      case \${vch_flags#-} in ''|*[!${GATE_RSYNC_SHORT_FLAGS}]*) vch_refuse "$vch_arg" ;; esac`,
    `      case \${vch_caps#e} in *[!A-Za-z0-9.]*) vch_refuse "$vch_arg" ;; esac ;;`,
    `    *) vch_refuse "$vch_arg" ;;`,
    "  esac",
    `  vch_opts="$vch_opts $vch_arg"`,
    "done",
    `[ -n "$vch_dot" ] || vch_refuse 'an rsync command without its "." argument'`,
    ...(prepare ? [prepare] : input.confined ? [enterPhysicalDirectory(input.targetPath, input.targetIdentity)] : []),
    `${input.receiverLease ? "" : "exec "}rsync --server $vch_opts . ${shellQuote(prepare || input.confined ? "./" : `${target}/`)}`,
    ...(input.receiverLease ? ["exit $?"] : []),
  ];
}
