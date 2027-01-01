import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "@/lib/ssh/sftp-timeout";
import path from "node:path";
import { Readable } from "node:stream";
import { guessContentType } from "@/lib/http/mime-types";

import { SftpNotFileError } from "@/lib/ssh/sftp-transfer";
import { connectSsh, readRemoteFile, usesAgentOnly } from "@/lib/ssh/client";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";

import { createLogger } from "@/lib/logging";
import {
  assertNotRecycled,
  assertRemotePathContained,
  assertStorageAccess,
  contentDownloadQuerySchema,
  getSftpNodeConnection,
  normalizeRemoteRelativePath,
  normalizeRemoteTargetPath,
  openContainedSftpRead,
  parseStorageRange,
  serveVideoQuality,
  storageAccessDeniedCopy,
  storageStreamResponse,
  toClientStorageError,
} from "@/lib/storage";

import { ValidationError, isAppError } from "@/lib/errors";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { jsonResponse } from "@/lib/http/json-response";
const logger = createLogger("api:storage:sftp-download");

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    { permission: "storage:read" },
    async ({ session }) => {
      const { nodeId, path: remotePath, download } = parseSearchParams(
        request,
        contentDownloadQuerySchema,
      );

      if (!nodeId) {
        return jsonResponse(
          { error: t("api.storage.missingNodeId", locale) },
          { status: 400 },
        );
      }

      if (!remotePath) {
        throw new ValidationError(t("api.storage.missingPath", locale));
      }

      const { node, credentials: connectionCredentials } = await getSftpNodeConnection(nodeId, session);

      const normalizedRelativePath = normalizeRemoteRelativePath(remotePath);
      const normalizedRemotePath = normalizeRemoteTargetPath(node.basePath, normalizedRelativePath);

      const accessDecision = await assertStorageAccess({
        session,
        storageNodeId: node.id,
        relativePath: normalizedRelativePath,
        operation: "read",
      });
      if (!accessDecision.allowed) {
        return jsonResponse(
          { error: storageAccessDeniedCopy(accessDecision.reason, locale) },
          { status: 403 },
        );
      }
      await assertNotRecycled(node.id, normalizedRelativePath, "read", node.driver, connectionCredentials.windowsOpenSsh);
      const fileName = path.basename(normalizedRemotePath);
      const contentType = guessContentType(fileName);

      return serveVideoQuality(request, async sourceRequest => {
        let file: Awaited<ReturnType<typeof openContainedSftpRead>> | undefined;
        const connection = { ...connectionCredentials, signal: sourceRequest.signal };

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
              fileName,
              fileSize: buffer.length,
              contentType,
              download,
            });
          }
          const client = await connectSsh({ ...connectionCredentials, enforceHostKeyPin: true }, sourceRequest.signal);
          file = await openContainedSftpRead(client, connection, node.basePath, normalizedRemotePath);
          const range = parseStorageRange(sourceRequest.headers.get("range"), file.stats.size);
          if (range instanceof Response) {
            file.close();
            return range;
          }
          return storageStreamResponse({
            stream: file.read(range.status === 206 ? { start: range.start, end: range.end } : undefined),
            idleTimeoutMs: SFTP_TRANSFER_IDLE_TIMEOUT_MS,
            range,
            fileName,
            fileSize: file.stats.size,
            contentType,
            download,
          });
        } catch (error) {
          file?.close();
          if (error instanceof SftpNotFileError) throw new ValidationError(t("backend.storageHardening.sftp.targetNotFile", locale));
          if (isAppError(error)) throw error;
          if (!sourceRequest.signal.aborted) logger.error("read remote file for download failed", error, { nodeId });
          return jsonResponse(
            toClientStorageError(
              t("api.storage.sftp.downloadFailed", locale),
            ),
            { status: 502 },
          );
        }
      });
    },
  );
}
