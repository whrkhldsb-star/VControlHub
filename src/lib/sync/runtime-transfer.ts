import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { shellQuote } from "@/lib/shell-quote";
import { buildSshParamsFromServer, execRemoteCommand, resolvePinnedCustomerSshHost, type SshConnectionParams } from "@/lib/ssh/client";
import type { ResolvedStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import type { OneWaySyncStats } from "./bidirectional";
import { remoteStep, SyncEndpointError, type SyncEndpointLabel } from "./endpoint-failure";
import { assertSyncRemoteSucceeded, parseRsyncOutput } from "./remote-result";
import {
  grantOneTimeTargetAccess,
  legFileStem,
  removeEphemeralFiles,
  SYNC_COMMAND_TIMEOUT_MS,
  writeEphemeralPrivateKey,
  writePinnedKnownHosts,
  type OneTimeAccess,
  type SyncLeg,
} from "./runtime-access";
import { assertSyncSourceUsable, type MirrorConsent, type SyncEndpointServer } from "./runtime-preflight";
import {
  buildRsyncCommand,
  buildSyncGateScript,
  buildTarSyncCommand,
  createSyncReceiverLease,
  retireSyncReceiverLease,
  syncReceiverLeasePath,
  getSyncTempKeyPath,
} from "./service-commands";
import { decryptSyncTargetCredentials } from "./service-credentials";
import type { SyncTargetAuth } from "./target-auth";

/** Push sourcePath → targetPath once (rsync or tar). Returns parsed stats + raw output. */
export async function runOneWayRsync(input: {
  mirrorBinding?: string[];
  mirrorConsent?: MirrorConsent;
  jobId: string;
  checkOwnership: () => Promise<void>;
  onCleanupPending: () => void;
  sourceConnection?: ResolvedStorageSshCredentials;
  targetConnection?: ResolvedStorageSshCredentials;
  signal: AbortSignal;
  /** Stops the transfer only. What the run left on both servers is still removed over `signal`'s connections. */
  cancelSignal?: AbortSignal;
  confined: boolean;
  leg: SyncLeg;
  /** How the source logs in to the target (resolved from the target server's choice). */
  auth: SyncTargetAuth;
  sourceServer: SyncEndpointServer;
  targetServer: SyncEndpointServer;
  sourcePath: string;
  targetPath: string;
  flags: string[];
  deleteOrphans: boolean;
  allowTarFallback: boolean;
  /** Only a leg that never deletes may create its own missing source. */
  createMissingSource: boolean;
  /** Called once everything is checked and prepared, just before the transfer itself starts. */
  onTransferStart?: () => void;
}): Promise<{ output: string; stats: OneWaySyncStats }> {
  await input.checkOwnership();
  const sourceSsh = { ...(input.sourceConnection ?? await buildSshParamsFromServer(input.sourceServer, input.sourceServer.sshKey, input.sourceServer.teamId)), signal: input.signal };
  const targetSsh: SshConnectionParams = { ...(input.targetConnection ?? await buildSshParamsFromServer(input.targetServer, input.targetServer.sshKey, input.targetServer.teamId)), signal: input.signal };
  // The source opens a separate SSH connection for the transfer, even if hub setup uses the Agent.
  const targetHost = targetSsh.connectHost ?? (input.targetServer.origin === "CUSTOMER" || targetSsh.pinCustomerHost
    ? await resolvePinnedCustomerSshHost(input.targetServer.host) : input.targetServer.host);
  const targetPort = input.targetServer.port || 22;
  const targetUser = input.targetServer.username || "root";
  const hostKeySha256 = input.targetServer.hostKeySha256;
  // Target setup can run entirely over the Agent, but the source still opens SSH to that target.
  if (targetSsh.enforceHostKeyPin && !hostKeySha256?.trim()) throw new BusinessError(t("backend.ssh.hostKeyNotPinned"));
  const legJobId = legFileStem(input.jobId, input.leg);
  // The reverse leg of a two-way job reads from the job's target: a refusal names the job's own side.
  const source: SyncEndpointLabel = { side: input.leg === "rev" ? "target" : "source", server: input.sourceServer.name, directory: input.sourcePath };
  const target: SyncEndpointLabel = { side: input.leg === "rev" ? "source" : "target", server: input.targetServer.name, directory: input.targetPath };
  // Credential mode hands the target's own key or password to the source: without one there is nothing to run with.
  if (input.auth === "credential" && input.targetConnection?.passphrase) {
    throw new BusinessError(t("backend.sync.targetKeyLocked", { server: target.server }));
  }
  const targetCredentials = input.auth === "credential" ? (input.targetConnection ?? decryptSyncTargetCredentials(input.targetServer)) : null;
  if (targetCredentials && !targetCredentials.privateKey && !targetCredentials.password) {
    throw new BusinessError(t("backend.sync.targetNoCredentials", { server: target.server }));
  }
  // Everything this leg leaves in the source host's /tmp, removed when it ends.
  const sourceFiles: string[] = [];
  let access: OneTimeAccess | null = null;
  let receiverLease: string | undefined;
  try {
    const directories = await assertSyncSourceUsable({
      reverse: input.leg === "rev",
      mirrorBinding: input.mirrorBinding,
      mirrorConsent: input.mirrorConsent,
      sourceSsh,
      targetSsh,
      sourceName: source.server,
      targetName: target.server,
      sourcePath: input.sourcePath,
      targetPath: input.targetPath,
      deleteOrphans: input.deleteOrphans,
      createMissingSource: input.createMissingSource,
      confined: input.confined,
    });
    if (hostKeySha256?.trim()) sourceFiles.push(getSyncTempKeyPath(legJobId, "known_hosts"));
    await writePinnedKnownHosts(sourceSsh, legJobId, targetHost, targetPort, hostKeySha256);
    const whichResult = await execRemoteCommand({
      ...sourceSsh,
      command: "which rsync 2>/dev/null || echo MISSING",
      timeout: 8000,
    });
    // which may exit non-zero when missing; we still read stdout for MISSING
    const useTar = whichResult.stdout.trim() === "MISSING";
    // Two-way sync keeps the newer copy; the tar fallback cannot tell which one that is.
    if (useTar && !input.allowTarFallback) throw new SyncEndpointError(source, "missingCommand", { command: "rsync" });
    receiverLease = syncReceiverLeasePath(legJobId);
    await remoteStep(target, execRemoteCommand({ ...targetSsh, command: createSyncReceiverLease(receiverLease), timeout: 15000 }));
    await input.checkOwnership();
    let command: string;
    if (!targetCredentials) {
      const keyPath = getSyncTempKeyPath(legJobId, useTar ? "tar" : "rsync");
      sourceFiles.push(keyPath);
      const transport = { ...directories, receiverLease, confined: input.confined, auth: "one-time-key" as const, targetUser, targetHost, targetPort, keyPath, hostKeySha256, jobId: legJobId };
      command = useTar
        ? buildTarSyncCommand({ ...transport, sourcePath: input.sourcePath })
        : buildRsyncCommand({ ...transport, sourcePath: input.sourcePath, flags: input.flags });
      access = await grantOneTimeTargetAccess({
        onCleanupPending: input.onCleanupPending,
        sourceSsh,
        targetSsh,
        jobId: input.jobId,
        leg: input.leg,
        transport,
        gateScript: buildSyncGateScript({ ...directories, receiverLease, confined: input.confined, mode: useTar ? "tar" : "rsync", targetPath: input.targetPath, allowDelete: input.deleteOrphans, jobId: legJobId }),
        targetLabel: `${input.targetServer.name ? `${input.targetServer.name} ` : ""}(${targetUser}@${targetHost}:${targetPort})`,
        targetUsesPassword: input.targetServer.connectionType === "PASSWORD",
      });
    } else {
      // The original way: the target's own key, or else its password for sshpass, in the source's /tmp for the run.
      const keyPath = targetCredentials.privateKey ? getSyncTempKeyPath(legJobId, useTar ? "tar" : "rsync") : undefined;
      const passwordEnvPath = !keyPath && targetCredentials.password ? getSyncTempKeyPath(legJobId, "env") : undefined;
      const transport = { ...directories, receiverLease, confined: input.confined, auth: "credential" as const, targetUser, targetHost, targetPort, keyPath, passwordEnvPath, hostKeySha256, jobId: legJobId };
      // Built before anything secret is written, so a refused value never leaves a file behind.
      command = useTar
        ? buildTarSyncCommand({ ...transport, sourcePath: input.sourcePath, targetPath: input.targetPath, deleteOrphans: input.deleteOrphans })
        : buildRsyncCommand({ ...transport, sourcePath: input.sourcePath, targetPath: input.targetPath, flags: input.flags });
      if (keyPath) {
        sourceFiles.push(keyPath);
        await writeEphemeralPrivateKey(sourceSsh, keyPath, targetCredentials.privateKey!);
      }
      if (passwordEnvPath) {
        sourceFiles.push(passwordEnvPath);
        await writeEphemeralPrivateKey(sourceSsh, passwordEnvPath, `SSHPASS=${shellQuote(targetCredentials.password!)}\n`);
      }
    }
    await input.checkOwnership();
    input.onTransferStart?.();
    const result = await execRemoteCommand({
      ...sourceSsh,
      command,
      signal: input.cancelSignal ? AbortSignal.any([input.signal, input.cancelSignal]) : input.signal,
      timeout: SYNC_COMMAND_TIMEOUT_MS,
    });
    assertSyncRemoteSucceeded(result, useTar ? "tar sync" : "rsync");
    const stats = parseRsyncOutput(result.stdout);
    return {
      output: result.stdout,
      stats: {
        totalFiles: stats.totalFiles,
        transferredFiles: stats.transferredFiles,
        totalSize: stats.totalSize,
      },
    };
  } finally {
    const [revocation, files, receiver] = await Promise.allSettled([
      access?.revoke(),
      removeEphemeralFiles(sourceSsh, sourceFiles),
      receiverLease && execRemoteCommand({ ...targetSsh, command: retireSyncReceiverLease(receiverLease), timeout: 15000 })
        .then(result => assertSyncRemoteSucceeded(result, "releasing receiver lease")),
    ]);
    if (files.status === "rejected") logError("[Sync] Could not remove temporary SSH credential files:", files.reason);
    const failure = [revocation, files, receiver].find(result => result.status === "rejected");
    if (failure?.status === "rejected") {
      input.onCleanupPending();
      throw failure.reason;
    }
  }
}
