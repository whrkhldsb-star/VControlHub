import { ValidationError } from "@/lib/errors";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import { shellQuote } from "@/lib/shell-quote";
import { t } from "@/lib/i18n/service-translations";

/* ── Types ────────────────────────────────────────────────── */

export type MirrorProof = {
  sourceManifest?: string;
  targetRoster?: string;
  displacedRoster?: string;
};

type SyncTransportBase = MirrorProof & {
  sourceRoster?: string;
  receiverLease?: string;
  sourceIdentity?: string;
  targetIdentity?: string;
  /** Operate relative to the already authorized physical directories. */
  confined?: boolean;
  targetUser: string;
  targetHost: string;
  targetPort: number;
  hostKeySha256?: string | null; // SSH host key pin for rsync/tar sync
  jobId?: string; // For generating temp known_hosts path
};

/** The run's one-time key (`./one-time-key`); the target's own credential stays on the hub. */
export type OneTimeKeyTransport = SyncTransportBase & {
  auth: "one-time-key";
  keyPath?: string;
};

/** The original way: the target's own credential, written to the source for the run. */
type CredentialTransport = SyncTransportBase & {
  auth: "credential";
  /** The target's own private key, written to the source host. */
  keyPath?: string;
  /**
   * A 0600 file on the source host holding `SSHPASS='…'` (written by the
   * runtime). The script sources it instead of carrying the password
   * in its own text, which `ps` showed to every local user for the whole run.
   */
  passwordEnvPath?: string;
};

export type SyncTransportInput = OneTimeKeyTransport | CredentialTransport;

export type RsyncCommandInput = { sourcePath: string; flags: string[] } & (
  | OneTimeKeyTransport
  | (CredentialTransport & { targetPath: string })
);

export type TarSyncCommandInput = { sourcePath: string } & (
  | OneTimeKeyTransport
  | (CredentialTransport & { targetPath: string; deleteOrphans: boolean })
);

/* ── Patterns ─────────────────────────────────────────────── */

const SSH_USERNAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const HOSTNAME_PATTERN = /^[A-Za-z0-9._:-]+$/;
const IPV6_BRACKETED_PATTERN = /^\[[0-9A-Fa-f:.]+\]$/;
const RSYNC_HOST_PATTERN = /^[A-Za-z0-9.:[\]@_-]+$/;

/* ── Sanitisation helpers ─────────────────────────────────── */

function assertSafeSshUsername(username: string): void {
  if (!SSH_USERNAME_PATTERN.test(username) || username.startsWith("-")) {
    throw new ValidationError(t("backend.sync.unsafeSshUsername"));
  }
}

function assertSafeHost(host: string): void {
  if ((!HOSTNAME_PATTERN.test(host) && !IPV6_BRACKETED_PATTERN.test(host)) || host.startsWith("-")) {
    throw new ValidationError(t("backend.sync.unsafeSshHost"));
  }
}

function formatRsyncHost(host: string): string {
  assertSafeHost(host);
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function formatSshHost(host: string): string {
  assertSafeHost(host);
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function buildRsyncTargetAddress(targetUser: string, targetHost: string): string {
  assertSafeSshUsername(targetUser);
  const address = `${targetUser}@${formatRsyncHost(targetHost)}`;
  if (!RSYNC_HOST_PATTERN.test(address)) {
    throw new ValidationError(t("backend.sync.unsafeRsyncTargetAddress"));
  }
  return address;
}

export function buildSshTargetAddress(targetUser: string, targetHost: string): string {
  assertSafeSshUsername(targetUser);
  return `${targetUser}@${formatSshHost(targetHost)}`;
}

function assertSafeSshPort(targetPort: number): void {
  if (!isValidTcpPort(targetPort)) {
    throw new ValidationError(t("backend.sync.unsafeSshPort"));
  }
}

/**
 * Sink for unpinned `UserKnownHostsFile=` in the sync transport. This
 * literal is deliberate: unlike the hub-local NULL_DEVICE (platform-paths),
 * these ssh argv run on the REMOTE source host — always POSIX, always
 * /dev/null. Do not "unify" it with the local null device.
 */
const REMOTE_NULL_DEVICE = "/dev/null";

function buildSshOptions(targetPort: number, hostKeySha256: string | null | undefined, knownHostsPath: string | undefined, quote: TransportQuote, batchMode: boolean): string {
  assertSafeSshPort(targetPort);
  const pinned = Boolean(hostKeySha256?.trim());
  if (pinned && !knownHostsPath) throw new ValidationError(t("backend.sync.pinnedSshSyncRequiresAKnownHostsPath"));
  return [
    `-o StrictHostKeyChecking=${pinned ? "yes" : "accept-new"}`,
    `-o UserKnownHostsFile=${quote(pinned ? knownHostsPath! : REMOTE_NULL_DEVICE)}`,
    // Nobody can answer a prompt on the source host. (Not in credential mode:
    // sshpass answers the password prompt, which BatchMode would suppress.)
    ...(batchMode ? ["-o BatchMode=yes"] : []),
    `-p ${targetPort}`,
  ].join(" ");
}

/* ── Temp-key path ────────────────────────────────────────── */

export function safeFileStem(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function getSyncTempKeyPath(jobId: string, purpose: "rsync" | "tar" | "known_hosts" | "env"): string {
  return `/tmp/app-sync-${purpose}-${safeFileStem(jobId)}`;
}

/* ── Command builders ─────────────────────────────────────── */

export function shellDoubleQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * How the consumer of a transport string treats quotes.
 *
 * rsync's `--rsh` value is not parsed by a shell: rsync splits it on
 * whitespace and execs the tokens directly, so shell quoting survives into
 * ssh's argv — `-i '/tmp/k'` makes ssh report "Identity file '/tmp/k' not
 * accessible" and silently fall through to another auth method. The tar
 * fallback pipes the same transport into a remote shell, where the quotes are
 * consumed as intended. Each builder therefore picks its own quoting.
 */
type TransportQuote = (value: string) => string;

/**
 * Every path we place inside an rsync transport is generated by
 * {@link getSyncTempKeyPath} (stem filtered to `[A-Za-z0-9_-]`) or is the
 * literal `/dev/null`, so none of them can contain anything that would need
 * quoting. Assert that invariant rather than quoting a value rsync would hand
 * to ssh with the quotes attached.
 */
export function assertUnquotedTransportPath(value: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) {
    throw new ValidationError(t("backend.sync.unsafeSshTransportPath"));
  }
  return value;
}

/**
 * The ssh command that carries the transfer from the source host, plus any
 * environment assignment that must be applied to the *outer* command instead
 * of the transport itself.
 */
export function buildSshTransport(
  input: SyncTransportInput,
  quote: TransportQuote,
): { transport: string; envSetup: string } {
  const knownHostsPath = input.hostKeySha256?.trim()
    ? getSyncTempKeyPath(input.jobId ?? "sync", "known_hosts")
    : undefined;
  const oneTimeKey = input.auth === "one-time-key";
  const sshCommand = ["ssh", buildSshOptions(input.targetPort, input.hostKeySha256, knownHostsPath, quote, oneTimeKey)];
  if (oneTimeKey) {
    // Offer only the one-time key. Otherwise ssh also tries the source user's
    // own keys and agent, and one the target accepts without the gate would
    // carry the transfer past it.
    if (input.keyPath) sshCommand.push("-o IdentitiesOnly=yes", "-i", quote(input.keyPath));
    return { transport: sshCommand.join(" "), envSetup: "" };
  }
  if (input.keyPath) sshCommand.push("-i", quote(input.keyPath));
  const base = sshCommand.join(" ");
  if (input.passwordEnvPath) {
    // SSHPASS keeps the password out of /proc/cmdline. It has to ride on the
    // outer command: rsync would exec a program literally named `SSHPASS=…`
    // ("Failed to exec"), so only the caller's shell can honour it. The value
    // comes from the env file, never from this script's text.
    return { transport: `sshpass -e ${base}`, envSetup: `. ${shellQuote(input.passwordEnvPath)} && export SSHPASS` };
  }
  return { transport: base, envSetup: "" };
}

export function withCredentialCleanup(command: string, input: SyncTransportInput): string {
  const paths = [
    input.keyPath,
    input.auth === "credential" ? input.passwordEnvPath : undefined,
    input.hostKeySha256?.trim() ? getSyncTempKeyPath(input.jobId ?? "sync", "known_hosts") : undefined,
  ].filter((value): value is string => Boolean(value));
  if (paths.length === 0) return command;
  return `trap 'rm -f -- ${paths.map(shellQuote).join(" ")}' EXIT\n${command}`;
}
