import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { lockDownloadClaim, updateClaimedDownload, type DownloadClaim } from "./claim";
import { assertOriginalGeneration, journalPublication } from "./publication-journal";
import { type CommitPinned, publishPinnedFile, type PublicationRoot } from "./pinned-publication";
import { publishAgentDownloadFile } from "./agent-relay";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logError } from "@/lib/logging";
import type { Aria2Status } from "@/lib/aria2/service";
import { buildSshParamsFromServer } from "@/lib/ssh/client";
import { completedDownloadBytes } from "./dto";
import { downloadWriteCapacity } from "./write-capacity";
import fs from "fs/promises";
import path from "path";
import { toRemoteChildPath } from "@/lib/downloads/remote-command";
import { shellQuote } from "@/lib/shell-quote";
import { relativePathFromDownloadTarget, indexDownloadedFileEntry } from "@/lib/downloads/helpers";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { executionRefusal, loadExecutionActor } from "@/lib/auth/execution-actor";
import { lockStorageWrite } from "@/lib/storage";
import { resolveRemoteContainment } from "@/lib/storage/remote-containment";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { resolveStorageSshCredentials, type StorageSshCredentialNode } from "@/lib/ssh/sftp-credentials";
import { resolveDownloadTargetPath } from "./target-path";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { sshBoundDrivers } from "@/lib/storage/drivers/capabilities";
import { BusinessError } from "@/lib/errors";
import {
  assertStorageAccess,
  largestAllowedWrite,
  type StorageWriteCapacity,
} from "@/lib/storage/access-control";
import { createHash } from "node:crypto";
import type { TransferManifest } from "./transfer-manifest";
import type { DownloadServer } from "./execution-context";

/**
 * Every file aria2 left in the relay folder, as "/"-separated paths. A
 * multi-file torrent arrives as a folder of files; only the top level used to
 * be read, so such a download failed after finishing and its files were
 * deleted. aria2's control files are skipped; anything
 * that is neither a file nor a folder (a link) is refused.
 */
export async function listRelayFiles(root: string, prefix = "", selected?: ReadonlyMap<string, string> | null): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(path.join(root, ...prefix.split("/").filter(Boolean)), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile() && entry.name.endsWith(".aria2") && !selected?.has(path.resolve(root, relative))) continue;
    if (entry.isDirectory()) out.push(...await listRelayFiles(root, relative, selected));
    else if (entry.isFile()) out.push(relative);
    else throw new Error("Relay output contains a non-file entry");
  }
  return out.sort();
}

/** Free space on the control plane that a relay download leaves alone, for the system and everything else on it. */
const RELAY_DISK_RESERVE_BYTES = 5 * 1024 ** 3;

/** Why a torrent of this size must not go on, or null: the creator's limits, or the disk the relay writes to. */
export async function relayCapacityProblem(
  totalBytes: number, completedBytes: number, limits: StorageWriteCapacity | undefined, dir: string,
  files: ReadonlyArray<Pick<Aria2Status["files"][number], "selected" | "length">> = [],
): Promise<string | null> {
  if (limits) {
    const { remainingBytes, maxFileBytes } = limits;
    const overQuota = remainingBytes !== null && BigInt(totalBytes) > remainingBytes;
    const oversizedFile = maxFileBytes !== null && files.some(file =>
      file.selected === "true" && BigInt(file.length) > maxFileBytes);
    if (overQuota || oversizedFile) return encodeStructuredMessage({ code: "backend.downloads.storageLimitExceeded" });
  }
  const stats = await fs.statfs(dir).catch(() => null);
  if (stats) {
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (totalBytes - completedBytes > free - RELAY_DISK_RESERVE_BYTES) return encodeStructuredMessage({ code: "backend.downloads.relayDiskInsufficient" });
  }
  return null;
}

export function relayExceedsLimits(files: Array<{ size: number }>, limits: StorageWriteCapacity): boolean {
  const total = files.reduce((sum, file) => sum + BigInt(file.size), BigInt(0));
  const largest = files.reduce((max, file) => (BigInt(file.size) > max ? BigInt(file.size) : max), BigInt(0));
  return (limits.maxFileBytes !== null && largest > limits.maxFileBytes)
    || (limits.remainingBytes !== null && total > limits.remainingBytes);
}

/** Detached processes are controlled via the bound server throughout their lifetime. */
export function resolveBoundDownloadEndpoint(node: StorageSshCredentialNode) {
  const endpoint = resolveStorageSshCredentials(node);
  const server = node.server;
  if (!server || endpoint.host.toLowerCase() !== server.host.toLowerCase() || endpoint.port !== server.port
    || endpoint.username !== server.username || endpoint.hostKeySha256 !== server.hostKeySha256) {
    throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.storageEndpointMismatch" }));
  }
  return endpoint;
}

async function verifyRelayDestination(db: Pick<Prisma.TransactionClient, "storageNode">, server: DownloadServer,
  node: { id: string; basePath: string | null }) {
  const current = await db.storageNode.findFirst({
    where: { id: node.id, driver: { in: sshBoundDrivers }, serverId: server.id, teamId: server.teamId,
      server: { enabled: true, teamId: server.teamId } },
    select: { basePath: true, teamId: true, host: true, port: true, username: true, hostKeySha256: true,
      server: { select: SSH_CONNECTION_SERVER_SELECT } },
  });
  if (!current?.server || current.basePath !== node.basePath
    || current.server.operatingSystem !== server.operatingSystem || current.server.managementMode !== server.managementMode) {
    throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
  }
  const endpoint = resolveBoundDownloadEndpoint(current);
  if (endpoint.host.toLowerCase() !== server.host.toLowerCase() || endpoint.port !== server.port
    || endpoint.username !== server.username || endpoint.hostKeySha256 !== server.hostKeySha256
    || endpoint.connectionType !== server.connectionType) {
    throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.storageEndpointMismatch" }));
  }
}

/** Re-admit the actual file and hold the quota and overwrite locks through its index update. */
export async function publishSftpDownloadFile(taskId: string, server: DownloadServer, targetPath: string,
  localPath: string, file: TransferManifest["files"][number], signal?: AbortSignal, claim?: DownloadClaim) {
  const node = server.storageNode;
  if (!node) throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
  const relative = relativePathFromDownloadTarget(node.basePath, targetPath, file.name);
  if (!relative) throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
  const task = await prisma.downloadTask.findFirstOrThrow({ where: { id: taskId, serverId: server.id, status: "RUNNING",
      server: { enabled: true, storageNode: { id: node.id } } }, select: { createdBy: true, teamId: true } });
  const actor = await loadExecutionActor(task.createdBy, task.teamId);
  if (!actor) throw new BusinessError(encodeStructuredMessage({ code: "backend.execution.ownerInactive" }));
  const refusal = await executionRefusal({ actor, createdBy: task.createdBy, teamId: task.teamId,
    permission: "storage:write", serverIds: [server.id], writesTo: { storageNodeId: node.id, relativePath: relative } }, assertStorageAccess);
  if (refusal) throw new BusinessError(refusal);
  signal?.throwIfAborted();
  await assertNotRecycled(node.id, relative, "write");
  await verifyRelayDestination(prisma, server, node);
  const params = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
  const base = resolveDownloadTargetPath(node.basePath, "");
  const target = toRemoteChildPath(targetPath, file.name);
  const remote = await resolveRemoteContainment(params, base, target);
  await transferFileViaSsh2(server, localPath, remote.target, taskId, signal, file.sha256, async (rename, state) => {
    const lock = await lockStorageWrite(node.id, relative);
    try {
      await assertNotRecycled(node.id, relative, "write");
      if (state && !(state.matches && file.publication?.staged === state.staged)) {
        assertOriginalGeneration(file, state.original);
        await journalPublication(taskId, claim, file, state.original, state.staged);
      }
      await prisma.$transaction(async tx => {
        await lockDownloadClaim(tx, claim);
        const binding = await tx.$queryRaw<{ id: string }[]>`
     SELECT n.id FROM "StorageNode" n JOIN servers s ON s.id = n."serverId"
     JOIN download_tasks d ON d."serverId" = s.id JOIN "User" u ON u.id = d."createdBy"
     WHERE n.id = ${node.id} AND s.id = ${server.id} AND d.id = ${taskId}
       AND d.status = 'RUNNING' AND d."createdBy" = ${task.createdBy} FOR SHARE OF u, n, s, d`;
        if (!binding.length) throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.taskStorageMissing" }));
        await verifyRelayDestination(tx, server, node);
        const actor = task.createdBy && await loadJobOwnerSession(task.createdBy, task.teamId, tx);
        if (!actor || !sessionHasPermission(actor, "storage:write")) throw new BusinessError(encodeStructuredMessage({ code: "backend.execution.permissionRevoked" }));
        const accessible = await tx.server.findFirst({ where: { id: server.id, enabled: true, ...serverTeamWhere(actor, "connect"),
            storageNode: { is: { id: node.id, ...activeCustomerTeamWhere(actor) } } }, select: { id: true } });
        if (!accessible) throw new BusinessError(encodeStructuredMessage({ code: "backend.execution.serverUnavailable" }));
        const capacity = await downloadWriteCapacity({ session: actor, storageNodeId: node.id,
          relativePath: path.posix.dirname(relative) }, path.posix.basename(relative), tx);
        if (capacity.denied) throw new BusinessError(encodeStructuredMessage({ code: "backend.execution.storageRevoked" }));
        const limit = largestAllowedWrite(capacity);
        if (limit !== null && BigInt(file.size) > limit) throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.storageLimitExceeded" }));
        signal?.throwIfAborted();
        lock.assertHeld();
        await lockDownloadClaim(tx, claim);
        await rename();
        await indexDownloadedFileEntry({ storageNode: node, targetPath: path.posix.dirname(target),
          fileName: path.posix.basename(file.name), size: file.size }, tx);
      }, { timeout: 30000 });
    } finally { await lock.release(); }
  }, { lexical: base, physical: remote.root });
}

export async function publishRelayFiles(taskId: string, server: DownloadServer, tempDir: string,
  targetPath: string, manifest: TransferManifest, signal?: AbortSignal, claim?: DownloadClaim) {
  if (server.agentStorageNodeId && (!server.agentRootIdentity || manifest.agentRootIdentity !== server.agentRootIdentity)) {
    throw new BusinessError(encodeStructuredMessage({ code: "backend.fileAgent.unavailable" }));
  }
  for (const file of manifest.files) {
    signal?.throwIfAborted();
    const task = await prisma.downloadTask.findUnique({ where: { id: taskId }, select: { status: true } });
    if (task?.status !== "RUNNING") throw new Error("Relay task is no longer running");
    if (server.agentStorageNodeId) {
      await publishAgentDownloadFile({ taskId, serverId: server.id, nodeId: server.agentStorageNodeId,
        localPath: path.join(tempDir, ...(file.sourceName ?? file.name).split("/")), targetPath, file, signal, claim });
      continue;
    }
    await publishSftpDownloadFile(taskId, server, targetPath, path.join(tempDir, ...(file.sourceName ?? file.name).split("/")), file, signal, claim);
  }
  signal?.throwIfAborted();
  const completed = await updateClaimedDownload(claim, signal, { where: { id: taskId, status: "RUNNING" },
    data: { status: "COMPLETED", fileName: manifest.files.length === 1 && !manifest.files[0]!.name.includes("/") ? manifest.files[0]!.name : null,
      progress: encodeStructuredMessage({ code: "backend.downloads.progress.completedAndTransferred" }), ...completedDownloadBytes(manifest.files) } });
  if (!completed.count) throw new Error("Relay task changed before finalization");
}

/* ── Verified SFTP file transfer ───────────────────────── */

export function relayStagingFiles(taskId: string, remoteFilePath: string) {
  const operation = createHash("sha256").update(`${taskId}\0${remoteFilePath}`).digest("hex").slice(0, 24);
  const directory = shellQuote(path.posix.dirname(remoteFilePath));
  const prefix = `.vch-${operation}-`;
  // Operate from a checked cwd. Old releases used a file and new releases use a private directory.
  const pattern = shellQuote(prefix + "*.part");
  const cleanup = [
    `if [ -d ${directory} ]; then`,
    ` cd -P -- ${directory} && [ "$(pwd -P)" = ${directory} ] || exit 1`,
    ` find . -maxdepth 1 -type f -name ${pattern} -delete || exit 1`,
    ` find . -maxdepth 1 -type d -name ${pattern} -exec sh -c 'base=$(pwd -P); for d do (cd -P -- "$d" && [ "$(pwd -P)" = "\${base%/}/\${d#./}" ] && [ "$(stat -c %u:%a .)" = "$(id -u):700" ] && rm -f -- body verified) && rmdir -- "$d" || exit 1; done' sh {} +`,
    "fi",
  ].join("\n");
  return { prefix, cleanup };
}

export async function transferFileViaSsh2(
  server: DownloadServer,
  localFilePath: string,
  remoteFilePath: string,
  taskId: string,
  signal: AbortSignal | undefined,
  expectedSha256: string,
  commit: CommitPinned,
  root: PublicationRoot,
): Promise<void> {
  if (!server.hostKeySha256?.trim()) {
    throw new BusinessError(encodeStructuredMessage({ code: "backend.downloads.hostKeyFingerprintRequiredForRelay" }));
  }
  signal?.throwIfAborted();
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error("Invalid relay file digest");
  const sshParams = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
  const { prefix } = relayStagingFiles(taskId, remoteFilePath);
  await publishPinnedFile(sshParams, remoteFilePath, prefix, expectedSha256, localFilePath, commit, signal, root);
}

/* ── Temp directory cleanup ────────────────────────────── */

export async function cleanupTemp(tempDir: string) {
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
  } catch (err) {
    logError("[DownloadAPI] Failed to cleanup temp dir:", err);
  }
}
