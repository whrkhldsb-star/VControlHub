import { randomBytes } from "node:crypto";

import { logError } from "@/lib/logging";
import { shellQuote } from "@/lib/shell-quote";
import { execRemoteCommand, writeRemoteFile, type SshConnectionParams } from "@/lib/ssh/client";
import {
  buildAuthorizedKeysGateOption,
  buildOneTimeKeyInstallCommand,
  buildOneTimeKeyRevokeCommand,
  generateOneTimeKeyPair,
  oneTimeKeyMarker,
} from "./one-time-key";
import { assertSyncRemoteSucceeded, remoteDetail } from "./remote-result";
import { buildSyncPeerProbeCommand, getSyncTempKeyPath, parseSyncPeerProbe } from "./service-commands";

/**
 * A sync may legitimately run for hours (first full copy, one huge file). The
 * old 10-minute hard timeout killed those every time; rsync's own
 * `--timeout` now catches a dead link. While the command runs, the job row is
 * touched so the 30-minute stale-RUNNING reclaim keeps meaning "worker died".
 */
export const SYNC_COMMAND_TIMEOUT_MS = 12 * 60 * 60 * 1000;

/** Forward (job source → job target) or, for bidirectional jobs, reverse. */
export type SyncLeg = "fwd" | "rev";

/** Names the leg's temp files on its source host. */
export function legFileStem(jobId: string, leg: SyncLeg): string {
  return `${jobId}-${leg}-leg`;
}

/* ── One-time private key on the source ───────────────────── */

export async function writeEphemeralPrivateKey(sourceSsh: SshConnectionParams, keyPath: string, privateKey: string): Promise<void> {
  const created = await execRemoteCommand({
    ...sourceSsh,
    command: `rm -f -- ${shellQuote(keyPath)} && umask 077 && : > ${shellQuote(keyPath)} && chmod 600 -- ${shellQuote(keyPath)}`,
    timeout: 15000,
  });
  // Otherwise the write below would create the file with the default mode.
  assertSyncRemoteSucceeded(created, "creating the one-time key file on the source");
  await writeRemoteFile({ ...sourceSsh, remotePath: keyPath, content: privateKey });
  await execRemoteCommand({
    ...sourceSsh,
    command: `chmod 600 -- ${shellQuote(keyPath)}`,
    timeout: 15000,
  });
}

/**
 * The command's own trap removes its key and known_hosts files, but only once
 * it runs: a failed write, or an SSH session that dropped before the command
 * started, left the key in the source host's /tmp. The runtime removes them
 * after every run as well.
 */
export async function removeEphemeralFiles(sourceSsh: SshConnectionParams, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const result = await execRemoteCommand({
    ...sourceSsh,
    command: `rm -f -- ${paths.map(shellQuote).join(" ")}`,
    timeout: 15000,
  });
  assertSyncRemoteSucceeded(result, "removing temporary SSH credential files");
}

export async function writePinnedKnownHosts(sourceSsh: SshConnectionParams, jobId: string, targetHost: string, targetPort: number, expectedFingerprint?: string | null): Promise<void> {
  const pin = expectedFingerprint?.trim();
  if (!pin) return;
  const knownHostsPath = getSyncTempKeyPath(jobId, "known_hosts");
  const scanHost = targetHost.startsWith("[") && targetHost.endsWith("]") ? targetHost.slice(1, -1) : targetHost;
  const keyscanResult = await execRemoteCommand({ ...sourceSsh, command: `ssh-keyscan -p ${targetPort} -T 5 -- ${shellQuote(scanHost)} 2>/dev/null`, timeout: 20000 });
  if (!keyscanResult.stdout.trim()) throw new Error(`Failed to verify target SSH host key: ssh-keyscan returned empty for ${targetHost}:${targetPort}`);
  const lines = keyscanResult.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let matchedLine = "";
  const observed: string[] = [];
  for (const line of lines) {
    const fingerprintResult = await execRemoteCommand({ ...sourceSsh, command: `printf '%s\n' ${shellQuote(line)} | ssh-keygen -lf - 2>/dev/null`, timeout: 10000 });
    const fingerprint = fingerprintResult.stdout.trim().split(/\s+/)[1] || "";
    if (fingerprint) observed.push(fingerprint);
    if (fingerprint === pin) { matchedLine = line; break; }
  }
  if (!matchedLine) throw new Error(`SSH host key mismatch for target ${targetHost}: expected ${pin}, got ${observed.join(", ") || "none"}. Sync aborted to prevent MITM.`);
  await execRemoteCommand({ ...sourceSsh, command: `rm -f -- ${shellQuote(knownHostsPath)} && umask 077 && : > ${shellQuote(knownHostsPath)} && chmod 600 -- ${shellQuote(knownHostsPath)}`, timeout: 15000 });
  await writeRemoteFile({ ...sourceSsh, remotePath: knownHostsPath, content: `${matchedLine}\n` });
}

/* ── One-time access to the target ────────────────────────── */

/**
 * A one-time key line stays valid on the target, even if nobody removes it,
 * for the longest a transfer may run (the tar commit connects again at its
 * end) plus this margin for clock differences between hub and target.
 */
const ONE_TIME_KEY_GRACE_MS = 60 * 60 * 1000;

export type OneTimeAccess = { revoke: () => Promise<void> };

/**
 * Give the source a one-time key to the target for this leg (see
 * `./one-time-key`): install the key, pinned to `gateScript`, on the target
 * over the hub's own connection; write the private half on the source; let the
 * source connect once to prove the target accepts it and learn the address it
 * connects from; re-add the line with `from=` that address. Any failure
 * removes the line again before the error propagates.
 *
 * There is deliberately no fallback to the target's own password or key: a
 * target that cannot take a key fails here with a message that says why.
 */
export async function grantOneTimeTargetAccess(input: {
  onCleanupPending: () => void;
  sourceSsh: SshConnectionParams;
  targetSsh: SshConnectionParams;
  jobId: string;
  leg: SyncLeg;
  transport: Parameters<typeof buildSyncPeerProbeCommand>[0] & { keyPath: string };
  gateScript: string;
  targetLabel: string;
  targetUsesPassword: boolean;
}): Promise<OneTimeAccess> {
  const run = `${input.leg}-${randomBytes(6).toString("hex")}`;
  const expiresAt = new Date(Date.now() + SYNC_COMMAND_TIMEOUT_MS + ONE_TIME_KEY_GRACE_MS);
  const keys = generateOneTimeKeyPair(oneTimeKeyMarker({ jobId: input.jobId, run, expiresAt }));
  const commandOption = buildAuthorizedKeysGateOption(input.gateScript, expiresAt);
  const install = async (from: string | null) => {
    const result = await execRemoteCommand({
      ...input.targetSsh,
      command: buildOneTimeKeyInstallCommand({ user: input.transport.targetUser, publicKey: keys.publicKey, commandOption, jobId: input.jobId, expiresAt, from }),
      timeout: 60000,
    });
    if (result.exitCode !== 0 || !result.stdout.includes("VCH_SYNC_KEY_INSTALLED")) {
      throw new Error(`Could not add the one-time sync key to ${input.targetLabel}'s authorized_keys: ${remoteDetail(result) || `exit ${result.exitCode}`}`);
    }
  };
  const revoke = async () => {
    try {
      const result = await execRemoteCommand({
        ...input.targetSsh,
        command: buildOneTimeKeyRevokeCommand({ jobId: input.jobId, run }),
        timeout: 60000,
      });
      assertSyncRemoteSucceeded(result, "removing the one-time sync key");
    } catch (error) {
      input.onCleanupPending();
      logError(`[Sync] Could not remove the one-time sync key ${run} from ${input.targetLabel}:`, error);
      throw error;
    }
  };
  try {
    await install(null);
    await writeEphemeralPrivateKey(input.sourceSsh, input.transport.keyPath, keys.privateKey);
    const probe = await execRemoteCommand({ ...input.sourceSsh, command: buildSyncPeerProbeCommand(input.transport), timeout: 60000 });
    const peer = probe.exitCode === 0 ? parseSyncPeerProbe(probe.stdout) : undefined;
    if (peer === undefined) {
      throw new Error(oneTimeKeyRefusedMessage(input.targetLabel, remoteDetail(probe) || `exit ${probe.exitCode}`, input.targetUsesPassword));
    }
    if (peer) await install(peer);
    else logError(`[Sync] ${input.targetLabel} did not report a usable source address; the one-time key stays without from=.`);
    return { revoke };
  } catch (error) {
    await revoke().catch(() => {}); // Keep the setup error; revoke already recorded the cleanup obligation.
    throw error;
  }
}

function oneTimeKeyRefusedMessage(targetLabel: string, detail: string, targetUsesPassword: boolean): string {
  const credential = targetUsesPassword ? "password" : "key";
  return `${targetLabel} did not accept the one-time sync key from the source server (${detail}). With a one-time key the source logs in with a key made for this run, so the target's sshd must allow public-key login for this user through ~/.ssh/authorized_keys${targetUsesPassword ? " (VControlHub itself logs in to this target with a password)" : ""}. To hand the target's own ${credential} to the source for the run instead, the original way, set this server's sync login to "Original".`;
}
