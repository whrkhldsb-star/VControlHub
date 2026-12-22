import { downloadRestrictedFile } from "./restricted-download";
/**
 * SFTP service — file transfer operations over SSH.
 *
 * Establishes an SSH connection per operation, opens the SFTP subsystem,
 * performs the requested file operation, then cleans up.
 *
 * All operations accept a `serverId` — the service looks up credentials
 * from the database and decrypts them before connecting.
 */

import { atomicSftpWrite, sftpDeadline } from "./sftp-operations";
import { Client } from "ssh2";
import {
  AGENT_FILE_MAX_BYTES,
  createRemoteDirectory,
  createVerifiedSshConfig,
  deleteRemoteFile,
  listRemoteDirectoryPage,
  readRemoteFile,
  renameRemoteFile,
  resolvePinnedCustomerSshHost,
  statRemoteEntry,
  statRemoteTargetTypes,
  writeRemoteFile,
  type RemoteTargetType,
  type SshConnectionParams,
} from "@/lib/ssh/client";
import type { Stats } from "ssh2";
import { Readable, PassThrough } from "node:stream";
import { loadEnabledServerForSftp } from "@/lib/ssh/server-target";
import { createLogger } from "@/lib/logging";
import {
  AppError,
  BusinessError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  isAppError,
} from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isHostKeyRejection } from "@/lib/ssh/host-key-error";
import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "./sftp-timeout";
import { HostKeyNotPinnedError } from "./refusals";

const logger = createLogger("sftp-service");

/**
 * Translate a raw SFTP/SSH error into a typed AppError with an accurate status
 * and a message safe to show the user. Without this, servers-side SFTP routes
 * let plain Errors reach `apiCatch(e, 500, ...)`, which — because the status is
 * >=500 — replaces the real reason ("no such file", "permission denied", "disk
 * full") with a generic fallback and always reports 500. AppErrors are passed
 * through by apiCatch, so mapping here restores useful errors and correct codes.
 */
function mapSftpError(error: unknown): never {
  if (isAppError(error)) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const lower = message.toLowerCase();

  if (code === "ENOENT" || code === 2 || /no such file|not found|不存在/.test(lower)) {
    throw new NotFoundError(message || t("backend.sftp.remotePathNotFound"));
  }
  if (
    code === 3 || // SSH_FX_PERMISSION_DENIED
    code === "EACCES" ||
    /permission denied|access denied|拒绝访问|not permitted/.test(lower)
  ) {
    throw new ForbiddenError(message || t("backend.sftp.permissionDenied"));
  }
  if (/not empty|目录非空|directory is not empty/.test(lower)) {
    throw new ConflictError(message);
  }
  if (/no space left|disk full|quota exceeded|磁盘空间/.test(lower)) {
    throw new BusinessError(message);
  }
  // Unknown remote failure: surface the real message as a 502 (upstream/remote
  // fault) so it is preserved rather than masked by the generic 500 fallback.
  throw new AppError({ code: "EXTERNAL_SERVICE_ERROR", message: message || t("backend.sftp.operationFailed"), status: 502 });
}

// ── Types ──────────────────────────────────────────────────────────

export type SftpDirEntry = {
  name: string;
  longname: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
  size: number;
  modifyTime: number;
  accessTime: number;
  owner: number;
  group: number;
};

// ── Path safety ────────────────────────────────────────────────────

/**
 * Normalise a remote path and reject obvious traversal attempts.
 * We allow absolute paths (common for root-SSH sessions) but block
 * null bytes and excessively long paths.
 *
 * A refusal is the caller's input, so it is a ValidationError: as a plain
 * Error it reached the route's catch-all and answered 500 "operation failed".
 */
export function sanitizeRemotePath(raw: string): string {
  if (!raw || typeof raw !== "string") {
    throw new ValidationError(t("backend.sftp.pathRequired"));
  }
  if (raw.includes("\0")) {
    throw new ValidationError(t("backend.sftp.pathHasNullByte"));
  }
  if (raw.length > 4096) {
    throw new ValidationError(t("backend.sftp.pathTooLong", { max: 4096 }));
  }
  // Normalise consecutive slashes
  return raw.replace(/\/{2,}/g, "/");
}

/** Reject filenames that contain path separators, traversal, or null bytes. */
export function sanitizeFileName(raw: string): string {
  if (!raw || typeof raw !== "string") {
    throw new ValidationError(t("backend.sftp.fileNameRequired"));
  }
  // Path separators and null bytes are the real traversal vectors and are
  // rejected outright. `.` / `..` are only dangerous as whole path segments,
  // which cannot occur here once "/" and "\" are banned — so a mere substring
  // ".." (e.g. "photo..jpg", "版本..备份.zip") is a legitimate filename and
  // must NOT be rejected.
  if (
    raw.includes("\0") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw === "." ||
    raw === ".."
  ) {
    throw new ValidationError(t("backend.sftp.fileNameInvalid"));
  }
  if (raw.length > 255) {
    throw new ValidationError(t("backend.sftp.fileNameTooLong", { max: 255 }));
  }
  return raw;
}

// ── Connection resolution ──────────────────────────────────────────

async function resolveServerConnection(serverId: string): Promise<SshConnectionParams> {
  return (await loadEnabledServerForSftp(serverId)).ssh;
}

function isAgentOnly(conn: SshConnectionParams) {
  return Boolean(conn.agentServerId && !conn.privateKey && !conn.password);
}

/**
 * Map a raw SSH transport error from session setup into a typed AppError.
 * Host-key verification failures (enforced pinning rejecting an unpinned or
 * changed host key) become a BusinessError whose message tells the operator
 * to pin the fingerprint first; other transport errors keep the original
 * detail appended to a translated prefix.
 */
function mapSshConnectError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (isHostKeyRejection(error)) {
    return new HostKeyNotPinnedError();
  }
  return new Error(`SSH connection error: ${message}`);
}

// ── SFTP session helper ────────────────────────────────────────────

type SftpSession = {
  sftp: import("ssh2").SFTPWrapper;
  client: Client;
  close: () => void;
};

async function openSftpSession(rawConn: SshConnectionParams, signal?: AbortSignal): Promise<SftpSession> {
  signal?.throwIfAborted();
  // ssh2's Client.connect dials `host` as given: the customer DNS pin that
  // connectSsh/withReusableSshClient apply must be resolved here as well, or a
  // customer server (Windows OpenSSH, Agent-managed with SSH credentials) is
  // reached through whatever its hostname resolves to right now.
  const conn = rawConn.pinCustomerHost && !rawConn.connectHost
    ? { ...rawConn, connectHost: await resolvePinnedCustomerSshHost(rawConn.host) }
    : rawConn;
  signal?.throwIfAborted();
  const client = new Client();
  let closed = false;
  let channel: SftpSession["sftp"] | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    try { channel?.end(); } finally { client.end(); }
  };
  try {
    channel = await sftpDeadline(() => new Promise<SftpSession["sftp"]>((resolve, reject) => {
      client.on("ready", () => {
        if (closed) return;
        client.sftp((err, sftp) => {
          if (err) reject(new Error(t("backend.ssh.sftpSubsystemError", { message: err.message })));
          else if (closed) sftp.end();
          else resolve(sftp);
        });
      });
      client.on("error", err => reject(mapSshConnectError(err)));
      const config = createVerifiedSshConfig({ ...conn, enforceHostKeyPin: true });
      client.connect({ ...config, readyTimeout: 15_000, keepaliveInterval: 5000, keepaliveCountMax: 3 });
    }), signal);
    return { sftp: channel, client, close };
  } catch (error) {
    close();
    throw error;
  }
}

// ── Public operations ──────────────────────────────────────────────

export async function listDirectory(
  serverId: string,
  remotePath: string,
  authorized?: { ssh: SshConnectionParams; root?: { path: string; windows: boolean }; signal?: AbortSignal },
) {
  const path = sanitizeRemotePath(remotePath);
  const params = authorized?.ssh ?? await resolveServerConnection(serverId);
  // Mapped like delete/mkdir/rename: a folder the account may not read used
  // to come back as the generic 500 "list failed", not "permission denied".
  const { entries, truncated } = await listRemoteDirectoryPage({ ...params, signal: authorized?.signal, remotePath: path }).catch(mapSftpError);
  // readdir reports a link itself (lstat). The file manager opens what a link
  // points at, as `ls` and every SFTP client do: a linked folder was neither
  // enterable nor downloadable. Access to the target is still checked per
  // request against its real path (assertSftpPathAccess).
  const MAX_LINKS_RESOLVED = 200;
  const links = entries.filter((entry) => entry.symlink).slice(0, MAX_LINKS_RESOLVED);
  const targets = new Map<string, RemoteTargetType>();
  if (links.length > 0) {
    const resolved = await statRemoteTargetTypes({
      ...params,
      root: authorized?.root, signal: authorized?.signal,
      remotePaths: links.map((entry) => `${path.replace(/\/$/, "")}/${entry.name}`),
    }).catch(() => {
      authorized?.signal?.throwIfAborted();
      return [] as RemoteTargetType[];
    });
    links.forEach((entry, index) => targets.set(entry.name, resolved[index] ?? null));
  }
  const result: SftpDirEntry[] = entries.map((entry) => {
    const target = targets.get(entry.name);
    const kind = target?.type ?? entry.type;
    return {
      name: entry.name,
      longname: entry.longname,
      isDirectory: kind === "directory",
      isFile: kind === "file",
      isSymlink: entry.symlink === true,
      size: target?.size ?? entry.size,
      modifyTime: Math.floor(entry.modifyTime / 1000),
      accessTime: Math.floor(entry.accessTime / 1000),
      owner: 0,
      group: 0,
    };
  });
  result.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { entries: result, truncated };
}

/**
 * Upload a readable stream to a remote path.
 * Returns the number of bytes written.
 */
export async function uploadFile(
  serverId: string,
  remotePath: string,
  sourceStream: Readable,
  authorizedConnection?: SshConnectionParams,
  root?: { path: string; windows: boolean },
): Promise<number> {
  const path = sanitizeRemotePath(remotePath);
  const conn = authorizedConnection ?? await resolveServerConnection(serverId);
  if (isAgentOnly(conn)) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of sourceStream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > AGENT_FILE_MAX_BYTES) {
        throw new BusinessError(t("backend.sftp.agentOnlyUploadLimit"));
      }
      chunks.push(buffer);
    }
    await writeRemoteFile({ ...conn, remotePath: path, content: Buffer.concat(chunks), root });
    return size;
  }
  const session = await openSftpSession(conn, conn.signal);

  try {
    return await atomicSftpWrite(session.sftp, path, async writeStream => {
      let bytesWritten = 0;

      return await new Promise<number>((resolve, reject) => {
        let settled = false;
        let idleTimer: NodeJS.Timeout | undefined;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          if (idleTimer) clearTimeout(idleTimer);
          // Destroy both ends so a half-failed pipe cannot leave the SSH
          // session open after we reject (resource leak / fd exhaustion).
          try {
            sourceStream.destroy(err);
          } catch {
            /* best-effort */
          }
          try {
            // ssh2 WriteStream.destroy typings omit the optional error arg.
            (writeStream as unknown as { destroy: (err?: Error) => void }).destroy(err);
          } catch {
            /* best-effort */
          }
          reject(err);
        };
        // Reset on progress; fire only after a true stall (no data for the idle
        // window) so an abandoned/hung upload frees the session instead of pinning
        // it until GC.
        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(
            () => fail(new Error(t("backend.ssh.uploadStalled", { seconds: SFTP_TRANSFER_IDLE_TIMEOUT_MS / 1000 }))),
            SFTP_TRANSFER_IDLE_TIMEOUT_MS,
          );
        };

        sourceStream.on("data", (chunk: Buffer) => {
          bytesWritten += chunk.length;
          resetIdle();
        });
        sourceStream.on("error", (err: Error) => {
          fail(new Error(`Upload source error: ${err.message}`));
        });

        writeStream.on("error", (err: Error) => {
          // Typed like every other SFTP operation here: a missing directory, a
          // refused write or a full disk used to reach the route as a plain
          // Error, which it can only answer with a blank "Upload failed" 500.
          try {
            mapSftpError(err);
          } catch (mapped) {
            fail(mapped instanceof Error ? mapped : new Error(`Upload write error: ${err.message}`));
          }
        });

        const succeed = () => {
          if (settled) return;
          settled = true;
          if (idleTimer) clearTimeout(idleTimer);
          resolve(bytesWritten);
        };
        writeStream.on("close", succeed);

        resetIdle();
        sourceStream.pipe(writeStream);
      });
    }, root, 0o644, conn.signal).catch(mapSftpError);
  } finally {
    // Always tear down the per-op SSH/SFTP session — including the success
    // path. The previous implementation only closed on sync throw before the
    // pipe started, leaking connections on every successful upload.
    session.close();
  }
}

/**
 * Download a remote file as a readable stream.
 * The caller is responsible for consuming the stream — when the stream
 * ends or errors, the SFTP session is automatically cleaned up.
 */
export async function downloadFile(
  serverId: string,
  remotePath: string,
  signal?: AbortSignal,
  authorizedConnection?: SshConnectionParams,
  root?: { path: string; windows: boolean; canonical: string[] } | void,
): Promise<{ stream: Readable; size: number }> {
  const path = sanitizeRemotePath(remotePath);
  const conn = authorizedConnection ?? await resolveServerConnection(serverId);
  if (root) {
    if (!root.canonical[0]) throw new ForbiddenError();
    return downloadRestrictedFile(conn, root, root.canonical[0], signal);
  }
  if (isAgentOnly(conn)) {
    const content = await readRemoteFile({ ...conn, remotePath: path, signal });
    return { stream: Readable.from(content), size: content.length };
  }
  const session = await openSftpSession(conn, signal);

  // Get file size for Content-Length header
  // Wrap stat in try/catch so a stat failure (missing file, permission denied)
  // does not leak the SSH/SFTP session -- close before re-throwing.
  let stats: Stats;
  try {
    stats = await sftpDeadline(() => new Promise<Stats>((resolve, reject) => {
      session.sftp.stat(path, (err, s) => {
        if (err) reject(err);
        else resolve(s);
      });
    }), signal);
  } catch (err) {
    session.close();
    mapSftpError(err);
  }

  if (stats.isDirectory()) {
    session.close();
    throw new ValidationError(t("backend.sftp.cannotDownloadDirectory"));
  }

  const readStream = session.sftp.createReadStream(path, {
    autoClose: true,
  });

  const passthrough = new PassThrough();

  // Tear the SSH/SFTP session down exactly once, from whichever end settles
  // first: a read error, the read finishing, the consumer aborting (HTTP client
  // disconnect), or an idle stall. `.pipe()` does NOT auto-destroy the source
  // when the destination is destroyed, so without the passthrough "close"
  // handler a cancelled download would pin the SSH connection until GC.
  let closed = false;
  let idleTimer: NodeJS.Timeout | undefined;
  const abort = () => passthrough.destroy();
  const teardown = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", abort);
    if (idleTimer) clearTimeout(idleTimer);
    try {
      readStream.destroy();
    } catch {
      /* best-effort */
    }
    session.close();
  };
  // Abort a stalled read (remote stops sending) so a hung download cannot pin
  // the session — and, for the VPS-backup job caller, hang the worker forever.
  // Reset on every chunk so a slow-but-progressing large file is never killed.
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      passthrough.destroy(
        new Error(t("backend.ssh.downloadStalled", { seconds: SFTP_TRANSFER_IDLE_TIMEOUT_MS / 1000 })),
      );
    }, SFTP_TRANSFER_IDLE_TIMEOUT_MS);
  };

  readStream.on("error", (err: Error) => {
    logger.error("SFTP download stream error", err, { serverId, path });
    passthrough.destroy(err);
    teardown();
  });

  readStream.on("close", teardown);
  readStream.on("data", resetIdle);
  // Consumer abort / passthrough error must also release the session.
  passthrough.on("close", teardown);

  resetIdle();
  readStream.pipe(passthrough);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();

  return { stream: passthrough, size: stats.size };
}

export async function deleteFile(
  serverId: string,
  remotePath: string,
  authorizedConnection?: SshConnectionParams,
): Promise<void> {
  const path = sanitizeRemotePath(remotePath);
  const params = authorizedConnection ?? await resolveServerConnection(serverId);
  try {
    const stats = await statRemoteEntry({ ...params, remotePath: path });
    await deleteRemoteFile({ ...params, remotePath: path, isDirectory: stats.type === "directory" });
  } catch (error) {
    mapSftpError(error);
  }
}

export async function makeDirectory(
  serverId: string,
  remotePath: string,
  authorizedConnection?: SshConnectionParams,
): Promise<void> {
  const path = sanitizeRemotePath(remotePath);
  const conn = authorizedConnection ?? await resolveServerConnection(serverId);
  try {
    await createRemoteDirectory({ ...conn, remotePath: path });
  } catch (error) {
    mapSftpError(error);
  }
}

export async function renameEntry(
  serverId: string,
  oldPath: string,
  newPath: string,
  authorizedConnection?: SshConnectionParams,
): Promise<void> {
  const src = sanitizeRemotePath(oldPath);
  const dst = sanitizeRemotePath(newPath);
  const conn = authorizedConnection ?? await resolveServerConnection(serverId);
  try {
    await renameRemoteFile({ ...conn, oldPath: src, newPath: dst });
  } catch (error) {
    mapSftpError(error);
  }
}
