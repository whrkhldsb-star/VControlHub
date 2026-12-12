import path from "node:path";
import { Readable } from "node:stream";
import type { Client } from "ssh2";

import { ValidationError } from "@/lib/errors";
import { apiError } from "@/lib/http/api-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { connectSsh, readRemoteFile, statRemoteEntry } from "@/lib/ssh/client";
import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "@/lib/ssh/sftp-timeout";
import { openManagedArchive } from "@/lib/storage/archive-access";
import {
  archiveStreamResponse,
  buildArchiveHeaders,
  closeSshClientOnStreamEnd,
  safeArchiveName,
  streamLocalTarGz,
  streamRemoteTarGz,
  supportsRemoteTar,
} from "@/lib/storage/archive-stream";
import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { openManagedLocalFile, pinLocalArchiveDirectory } from "@/lib/storage/open-local-file";
import { resolveStoragePathWithinBase } from "@/lib/storage/path-utils";
import { assertRemotePathContained } from "@/lib/storage/remote-containment";
import { normalizeRemoteTargetPath } from "@/lib/storage/remote-path";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";
import { requestedShareRange, type ByteRange } from "./byte-range";
import type { ResolvedShare } from "./download-access";
import { fileHeaders, fileResponse, rangeNotSatisfiable } from "./download-response";
import { assertShareTargetNotDeleted } from "./service";

/** Open the file and, once its size is known, the part of it `select` picks (null: all of it). */
async function openSftpFile(client: Client, remotePath: string, select: (size: number) => ByteRange | "unsatisfiable" | null) {
  return new Promise<{ stream: Readable | null; size: number; range: ByteRange | null }>((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) return reject(err);
      sftp.open(remotePath, "r", (openError, handle) => {
        if (openError) return reject(openError);
        sftp.fstat(handle, (statErr, stats) => {
          if (statErr || !stats.isFile()) {
            sftp.close(handle, () => {});
            return reject(statErr ?? new Error("Missing share target"));
          }
          const range = select(stats.size);
          if (range === "unsatisfiable") {
            sftp.close(handle, () => {});
            return resolve({ stream: null, size: stats.size, range: null });
          }
          resolve({
            stream: sftp.createReadStream(remotePath, { handle, ...(range ? { start: range.start, end: range.end } : {}) }) as Readable,
            size: stats.size,
            range,
          });
        });
      });
    });
  });
}

type ShareTarget = {
  targetPath: string;
  wantsArchive: boolean;
  inline: boolean;
  ignoreCase: boolean;
  preview: boolean;
};

export async function openShareResponse(
  share: ResolvedShare,
  request: Request,
  head: boolean,
  locale: Locale,
  { targetPath, wantsArchive, inline, ignoreCase, preview }: ShareTarget,
) {
  const node = share.storageNode;
  try {
    await assertShareTargetNotDeleted(share.storageNodeId, targetPath, node.driver, ignoreCase);
  } catch {
    return apiError({ code: "NOT_FOUND", message: t("apiShareToken.invalidToken", locale), status: 404 });
  }

  const transport = findStorageDriverCapabilities(node.driver)?.transport;
  if (wantsArchive && transport === "ssh" && !supportsRemoteTar(node)) {
    return apiError({ code: "VALIDATION_FAILED", message: t("backend.storage.archiveNeedsLinuxSsh", locale), status: 400 });
  }
  const fileName = targetPath.split("/").pop() || share.name || targetPath;
  const headResponse = (size?: number) => new Response(null, { headers: wantsArchive
    ? buildArchiveHeaders(safeArchiveName(share.name || fileName)) : fileHeaders({ fileName, size, inline, preview }) });

  if (transport === "webdav" || transport === "file-agent") {
    if (wantsArchive) return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.unsupportedDriver", locale), status: 400 });
    try {
      if (head) {
        const { createRemoteStorageClient } = await import("@/lib/storage/agent-file-client");
        const entry = await createRemoteStorageClient({ ...node, expectedRoot: share.agentRootIdentity ?? undefined }).stat(targetPath, true);
        if (!entry || entry.isDirectory) throw new Error("Missing share target");
        return headResponse(entry.size);
      }
      const { streamStorageFile } = await import("@/lib/storage/file-content");
      const remoteNode = { ...node, expectedRoot: share.agentRootIdentity ?? undefined };
      let range: ByteRange | null = null;
      if (request.headers.has("range")) {
        // The range is sent on to the node, so the size has to be known first.
        const { createRemoteStorageClient } = await import("@/lib/storage/agent-file-client");
        const entry = await createRemoteStorageClient(remoteNode).stat(targetPath, true);
        if (!entry || entry.isDirectory) throw new Error("Missing share target");
        const selected = requestedShareRange(request, entry.size);
        if (selected === "unsatisfiable") return rangeNotSatisfiable(entry.size);
        range = selected;
      }
      const opened = range ? await streamStorageFile(remoteNode, targetPath, range) : await streamStorageFile(remoteNode, targetPath);
      const stream = opened.stream as Readable;
      stream.once("close", opened.close);
      stream.once("error", opened.close);
      return fileResponse(stream, { size: opened.size, fileName, inline, range, preview });
    } catch {
      return apiError({ code: "NOT_FOUND", message: t("apiShareToken.remoteNotFound", locale), status: 404 });
    }
  }

  if (transport === "filesystem") {
    const resolved = resolveStoragePathWithinBase(node.basePath, targetPath);
    if (!resolved.ok) {
      return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
    }
    const absolutePath = resolved.path;
    try {
      if (wantsArchive) {
        if (head) {
          const pinned = await pinLocalArchiveDirectory(node.basePath, targetPath);
          await pinned.close();
          return headResponse();
        }
        const stream = await openManagedArchive({
          storageNodeId: node.id,
          caseInsensitive: ignoreCase,
          relativePath: targetPath,
          signal: request.signal,
          open: async excluded => {
            const pinned = await pinLocalArchiveDirectory(node.basePath, targetPath);
            try {
              return streamLocalTarGz(pinned.cwd ?? absolutePath, path.basename(absolutePath), excluded, pinned);
            } catch (error) {
              await pinned.close();
              throw error;
            }
          },
        });
        return archiveStreamResponse(stream, safeArchiveName(share.name || path.basename(absolutePath)));
      }
      const handle = await openManagedLocalFile(node.basePath, targetPath);
      try {
        const { size } = await handle.stat();
        if (head) { await handle.close(); return headResponse(size); }
        const range = requestedShareRange(request, size);
        if (range === "unsatisfiable") { await handle.close(); return rangeNotSatisfiable(size); }
        return fileResponse(handle.createReadStream(range ?? undefined), { size, fileName, inline, range, preview });
      } catch (error) { await handle.close(); throw error; }
    } catch {
      return apiError({ code: "NOT_FOUND", message: t("apiShareToken.localNotFound", locale), status: 404 });
    }
  }

  if (transport === "ssh") {
    let remotePath: string;
    try {
      remotePath = normalizeRemoteTargetPath(node.basePath, targetPath);
    } catch {
      return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
    }
    let credentials: ReturnType<typeof resolveStorageSshCredentials>;
    try {
      credentials = resolveStorageSshCredentials(node);
    } catch (err) {
      return apiError({ code: "VALIDATION_FAILED", message: getErrorMessage(err, t("apiShareToken.missingRemoteCredentials", locale)), status: 400 });
    }
    let client: Client | null = null;
    try {
      const agentOnly = Boolean(
        credentials.agentServerId && !credentials.privateKey && !credentials.password,
      );
      if (agentOnly) {
        if (wantsArchive) {
          return apiError({
            code: "VALIDATION_FAILED",
            message: t("apiShareToken.agentArchiveNeedsDirect", locale),
            status: 400,
          });
        }
        try {
          remotePath = await assertRemotePathContained(credentials, node.basePath, remotePath);
          if (head) {
            const entry = await statRemoteEntry({ ...credentials, remotePath });
            if (entry.type !== "file") throw new Error("Missing share target");
            return headResponse(entry.size);
          }
          const buffer = await readRemoteFile({ ...credentials, remotePath });
          const range = requestedShareRange(request, buffer.length);
          if (range === "unsatisfiable") return rangeNotSatisfiable(buffer.length);
          return fileResponse(Readable.from(range ? buffer.subarray(range.start, range.end + 1) : buffer), { size: buffer.length, fileName, inline: inline && !wantsArchive, range, preview });
        } catch {
          return apiError({
            code: "VALIDATION_FAILED",
            message: t("apiShareToken.agentFileNeedsDirect", locale),
            status: 400,
          });
        }
      }
      client = await connectSsh({
        host: credentials.host,
        pinCustomerHost: credentials.pinCustomerHost,
        port: credentials.port,
        username: credentials.username,
        hostKeySha256: credentials.hostKeySha256,
        // Fail closed on unpinned SFTP nodes, matching the terminal and
        // command channels — this path sends the stored credential.
        enforceHostKeyPin: true,
        agentServerId: credentials.agentServerId,
        privateKey: credentials.privateKey,
        passphrase: credentials.passphrase,
        password: credentials.password,
        readyTimeout: 15000,
        timeout: 10000,
      });
      remotePath = await assertRemotePathContained(credentials, node.basePath, remotePath, client);
      if (head) {
        const entry = await statRemoteEntry({ ...credentials, remotePath });
        if (entry.type !== (wantsArchive ? "directory" : "file")) throw new Error("Missing share target");
        return headResponse(entry.size);
      }
      if (wantsArchive) {
        const archiveClient = client;
        const stream = await openManagedArchive({
          storageNodeId: node.id,
          relativePath: targetPath,
          signal: request.signal,
          open: (excluded) => streamRemoteTarGz(archiveClient, node, remotePath, excluded, request.signal),
        });
        const response = archiveStreamResponse(stream, safeArchiveName(share.name || fileName));
        closeSshClientOnStreamEnd(stream, client);
        client = null;
        return response;
      }
      const { stream, size, range } = await openSftpFile(client, remotePath, (fileSize) => requestedShareRange(request, fileSize));
      if (!stream) return rangeNotSatisfiable(size);
      const response = fileResponse(stream, { size, fileName, inline, range, preview }, SFTP_TRANSFER_IDLE_TIMEOUT_MS);
      closeSshClientOnStreamEnd(stream, client);
      client = null;
      return response;
    } catch (error) {
      if (error instanceof ValidationError) return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
      return apiError({ code: "NOT_FOUND", message: t("apiShareToken.remoteNotFound", locale), status: 404 });
    } finally {
      client?.end();
    }
  }

  return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.unsupportedDriver", locale), status: 400 });
}
