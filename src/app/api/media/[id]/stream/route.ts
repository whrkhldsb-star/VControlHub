import { findStorageDriverCapabilities, isVideoRendition } from "@/lib/storage/client";
import {
  assertRemotePathContained,
  assertStorageAccess,
  createRemoteStorageClient,
  normalizeRemoteTargetPath,
  normalizeStorageRelativePath,
  openContainedSftpRead,
  openManagedLocalFile,
  openRemoteRead,
  parseStorageRange,
  serveVideoQuality,
  storageAccessDeniedCopy,
  storageStreamResponse,
  toClientStorageError,
} from "@/lib/storage";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/translations";
import { Readable } from "node:stream";
import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "@/lib/ssh/sftp-timeout";
import { z } from "zod";

import { connectSsh, readRemoteFile, usesAgentOnly } from "@/lib/ssh/client";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { guessContentType } from "@/lib/http/mime-types";
import { createLogger } from "@/lib/logging";
import { getMediaItem } from "@/lib/media/service";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { isAppError, ValidationError } from "@/lib/errors";

import { apiError } from "@/lib/http/api-error";
import { jsonResponse } from "@/lib/http/json-response";
export const dynamic = "force-dynamic";

const logger = createLogger("api:media:stream");

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "storage:read",
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.read.media.b0e4a112"),
    },
    async ({ session }) => {
      const locale = await getServerLocale();
      const { id } = await params;
      const { download } = parseSearchParams(
        request,
        z.object({
          download: z
            .string()
            .optional()
            .transform((value) => value === "1"),
        }),
      );
      const source = await getMediaItem(id, session, {
        includeCredentials: true,
      });
      if (!source || !source.storageNode)
        return apiError({
          code: "NOT_FOUND",
          message: apiCopy("apiCopy.media.not.found.287cb4d8"),
          status: 404,
        });

      const node = source.storageNode;
      const item = { id, name: source.name, mimeType: guessContentType(source.name, source.mimeType) };
      // Normalize once and authorize once — on the NORMALIZED path. The
      // previous flow ran a first ACL on the raw stored path and a second one
      // after normalization, doubling every node/grant lookup per request (and
      // authorizing the pre-normalization path in the first pass).
      const normalizedRelative = normalizeStorageRelativePath(source.relativePath);
      if (!normalizedRelative.ok) {
        return jsonResponse(
          toClientStorageError(
            apiCopy("apiCopy.requested.path.exceeds.storage.node.root.directory.d786fee2"),
          ),
          { status: 400 },
        );
      }
      const accessDecision = await assertStorageAccess({
        session,
        storageNodeId: node.id,
        relativePath: normalizedRelative.path,
        operation: "read",
      });
      if (!accessDecision.allowed) {
        return apiError({
          code: "FORBIDDEN",
          message: storageAccessDeniedCopy(accessDecision.reason, locale),
          status: 403,
        });
      }

      const transport = findStorageDriverCapabilities(node.driver)?.transport;
      if (transport === "filesystem") {
        return serveVideoQuality(request, sourceRequest =>
          streamLocalMedia(sourceRequest, item, node.basePath, normalizedRelative.path, download));
      }

      if (transport === "webdav" || transport === "file-agent") {
        const client = createRemoteStorageClient(node);
        const needsSize = !download && isVideoRendition(new URL(request.url).searchParams.get("quality"));
        const entry = await client.stat(normalizedRelative.path, false, needsSize);
        if (!entry || entry.isDirectory) return apiError({ code: "NOT_FOUND", message: apiCopy("apiCopy.file.not.found.or.temporarily.cannot.be.read.3cc644d2"), status: 404 });
        return serveVideoQuality(request, async sourceRequest => {
          const range = parseStorageRange(sourceRequest.headers.get("range"), entry.size);
          if (range instanceof Response) return range;
          const { stream } = await openRemoteRead(client, normalizedRelative.path, entry, range.status === 206 ? range : undefined, sourceRequest.signal);
          return storageStreamResponse({ stream, range, contentType: item.mimeType, fileName: item.name, fileSize: entry.size, download });
        });
      }

      if (transport !== "ssh") {
        return apiError({
          code: "VALIDATION_FAILED",
          message: apiCopy("apiCopy.this.storage.node.does.not.support.media.streaming.48198857"),
          status: 400,
        });
      }

      let normalizedRemotePath: string;
      try {
        normalizedRemotePath = normalizeRemoteTargetPath(
          node.basePath,
          normalizedRelative.path,
        );
      } catch {
        return jsonResponse(
          toClientStorageError(
            apiCopy("apiCopy.requested.path.exceeds.storage.node.root.directory.d786fee2"),
          ),
          { status: 400 },
        );
      }

      const connectionCredentials = (() => {
        try {
          return resolveStorageSshCredentials(node);
        } catch (error) {
          return error instanceof Error
            ? error
            : new Error(
                "Missing remote host address or connection credentials, cannot connect",
              );
        }
      })();
      if (connectionCredentials instanceof Error) {
        return apiError({
          code: "VALIDATION_FAILED",
          message: connectionCredentials.message,
          status: 400,
        });
      }
      return serveVideoQuality(request, async sourceRequest => {
        const connection = { ...connectionCredentials, signal: sourceRequest.signal };
        let file: Awaited<ReturnType<typeof openContainedSftpRead>> | undefined;
        try {
          if (usesAgentOnly(connectionCredentials)) {
            const containedPath = await assertRemotePathContained(connection, node.basePath, normalizedRemotePath);
            const buffer = await readRemoteFile({ ...connection, remotePath: containedPath });
            const range = parseStorageRange(sourceRequest.headers.get("range"), buffer.length);
            if (range instanceof Response) return range;
            const selected = buffer.subarray(range.start, range.end + 1);
            return storageStreamResponse({
              stream: Readable.from(selected),
              range,
              contentType: item.mimeType,
              fileName: item.name,
              fileSize: buffer.length,
              download,
            });
          }
          const client = await connectSsh({
            host: connectionCredentials.host,
            pinCustomerHost: connectionCredentials.pinCustomerHost,
            port: connectionCredentials.port,
            username: connectionCredentials.username,
            hostKeySha256: connectionCredentials.hostKeySha256,
            // Fail closed on unpinned SFTP nodes, matching the terminal and
            // command channels — this path sends the stored credential.
            enforceHostKeyPin: true,
            privateKey: connectionCredentials.privateKey,
            passphrase: connectionCredentials.passphrase,
            password: connectionCredentials.password,
          }, sourceRequest.signal);
          // Contained and read on one connection, as the file manager's download does: one handshake per range request.
          file = await openContainedSftpRead(client, connection, node.basePath, normalizedRemotePath);
          const range = parseStorageRange(sourceRequest.headers.get("range"), file.stats.size);
          if (range instanceof Response) {
            file.close();
            return range;
          }
          return storageStreamResponse({
            stream: file.read(range.status === 206 ? range : undefined),
            range,
            contentType: item.mimeType,
            fileName: item.name,
            fileSize: file.stats.size,
            download,
            idleTimeoutMs: SFTP_TRANSFER_IDLE_TIMEOUT_MS,
          });
        } catch (error) {
          file?.close();
          if (error instanceof ValidationError) return jsonResponse(toClientStorageError(error.message), { status: 400 });
          // Typed errors already carry the real reason and status — the agent-only
          // read path throws BusinessError("agent-only reads are limited to 5 MB")
          // at 422, and flattening that into the generic 502 below told the user
          // the node could not be reached when in fact the file was simply too
          // large for that transport. Let withApiRoute render them as-is.
          if (isAppError(error)) throw error;
          if (!sourceRequest.signal.aborted) logger.error("read remote media stream failed", error, {
            id,
            nodeId: node.id,
          });
          return jsonResponse(
            toClientStorageError(
              "Failed to fetch remote media, please check if the file exists or the node can be connected",
            ),
            { status: 502 },
          );
        }
      });
    },
  );
}

async function streamLocalMedia(
  request: Request,
  item: Pick<NonNullable<Awaited<ReturnType<typeof getMediaItem>>>, "id" | "mimeType" | "name">,
  basePath: string,
  relativePath: string,
  download: boolean,
) {
  let handle: Awaited<ReturnType<typeof openManagedLocalFile>> | undefined;
  let streamed = false;
  try {
    handle = await openManagedLocalFile(basePath, relativePath);
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      await handle.close();
      handle = undefined;
      return apiError({
        code: "VALIDATION_FAILED",
        message: apiCopy("apiCopy.target.is.not.a.playable.file.a829624f"),
        status: 400,
      });
    }
    const range = parseStorageRange(
      request.headers.get("range"),
      fileStat.size,
    );
    if (range instanceof Response) {
      await handle.close();
      handle = undefined;
      return range;
    }
    const stream = handle.createReadStream({
      start: range.start,
      end: range.end,
      autoClose: true,
      signal: request.signal,
    });
    streamed = true;
    return storageStreamResponse({
      stream,
      range,
      contentType: item.mimeType,
      fileName: item.name,
      fileSize: fileStat.size,
      download,
    });
  } catch (error) {
    if (handle && !streamed) await handle.close().catch(() => undefined);
    logger.error("read local media stream failed", error, { id: item.id });
    return apiError({
      code: "NOT_FOUND",
      message: apiCopy("apiCopy.file.not.found.or.temporarily.cannot.be.read.3cc644d2"),
      status: 404,
    });
  }
}
