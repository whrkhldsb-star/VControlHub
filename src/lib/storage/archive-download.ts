import { findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { streamRemoteDriveArchive } from "@/lib/storage/remote-archive";
import { openManagedArchive } from "@/lib/storage/archive-access";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t, type Locale } from "@/lib/i18n/service-translations";
import path from "node:path";
import { NextResponse } from "next/server";
import type { Client } from "ssh2";
import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import {
  archiveStreamResponse,
  closeSshClientOnStreamEnd,
  connectArchiveSsh,
  safeArchiveName,
  streamLocalTarGz,
  streamRemoteTarGz,
  supportsRemoteTar,
} from "@/lib/storage/archive-stream";
import { hasCaseInsensitiveLocalPaths, normalizeStorageRelativePath, resolveStoragePathWithinBase } from "@/lib/storage/path-utils";
import { pinLocalArchiveDirectory } from "@/lib/storage/open-local-file";
import { normalizeRemoteTargetPath, toClientStorageError } from "@/lib/storage/remote-path";
import { assertRemotePathContained } from "@/lib/storage/remote-containment";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import type { storageFileQuerySchema } from "@/lib/storage/schema";
import { isDirectoryEntry } from "./mime-constants";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import type { z } from "zod";

const logger = createLogger("api:storage:archive-download");

async function findDirectoryEntry(
  nodeId: string,
  relativePath: string,
  session: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">,
) {
  return prisma.fileEntry.findFirst({
    where: {
      storageNodeId: nodeId,
      relativePath,
      isDeleted: false,
      storageNode: {
        ...teamWhere(session),
      },
    },
    include: {
      storageNode: {
        select: {
          id: true,
          name: true,
          driver: true,
          basePath: true,
          webdavConfigEncrypted: true,
          host: true,
          port: true,
          username: true,
          teamId: true,
          hostKeySha256: true,
          server: { select: SSH_CONNECTION_SERVER_SELECT },
        },
      },
    },
  });
}

export async function downloadDirectoryArchive(
  session: SessionPayload,
  query: z.infer<typeof storageFileQuerySchema>,
  locale: Locale,
  signal: AbortSignal,
) {
  const { nodeId, path: requestedPath } = query;
  if (!nodeId) {
    throw new ValidationError(apiCopy("apiCopy.missing.nodeid.parameter.6d98c74c"));
  }
  if (!requestedPath) {
    throw new ValidationError(apiCopy("apiCopy.missing.path.parameter.352f3af2"));
  }

  const normalizedPath = normalizeStorageRelativePath(requestedPath);
  if (!normalizedPath.ok) {
    throw new ValidationError(normalizedPath.reason);
  }

  const entry = await findDirectoryEntry(nodeId, normalizedPath.path, session);
  if (!entry) {
    throw new NotFoundError(apiCopy("apiCopy.directory.entry.not.found.ddf8c64a"));
  }
  if (!isDirectoryEntry(entry)) {
    throw new ValidationError(apiCopy("apiCopy.target.is.not.a.directory.b74f7510"));
  }

  const accessDecision = await assertStorageAccess({
    session,
    storageNodeId: entry.storageNode.id,
    relativePath: entry.relativePath,
    operation: "read",
  });
  if (!accessDecision.allowed) {
    return NextResponse.json(
      { error: storageAccessDeniedCopy(accessDecision.reason, locale) },
      { status: 403 },
    );
  }

  const archiveName = safeArchiveName(entry.name);

  const transport = findStorageDriverCapabilities(entry.storageNode.driver)?.transport;
  if (transport === "filesystem") {
    const resolved = resolveStoragePathWithinBase(entry.storageNode.basePath, entry.relativePath);
    if (!resolved.ok) {
      throw new ValidationError(resolved.reason);
    }
    const stream = await openManagedArchive({
      storageNodeId: entry.storageNode.id, relativePath: entry.relativePath, signal,
      caseInsensitive: hasCaseInsensitiveLocalPaths(entry.storageNode.driver),
      open: async (excluded) => {
        let pinned: Awaited<ReturnType<typeof pinLocalArchiveDirectory>>;
        try {
          pinned = await pinLocalArchiveDirectory(entry.storageNode.basePath, entry.relativePath);
        } catch (error) {
          if (error instanceof ValidationError) throw error;
          throw new NotFoundError(apiCopy("apiCopy.local.directory.not.found.or.cannot.be.read.fddf033b"));
        }
        try {
          return streamLocalTarGz(pinned.cwd ?? resolved.path, path.basename(resolved.path), excluded, pinned);
        } catch (error) {
          await pinned.close();
          throw error;
        }
      },
    });
    return archiveStreamResponse(stream, archiveName);
  }

  if (transport === "file-agent" || transport === "webdav") {
    const stream = await openManagedArchive({
      storageNodeId: entry.storageNode.id, relativePath: entry.relativePath, signal,
      open: excluded => streamRemoteDriveArchive(entry.storageNode, entry.relativePath, excluded, session, signal),
    });
    return archiveStreamResponse(stream, archiveName);
  }

  if (transport !== "ssh") {
    throw new ValidationError(apiCopy("apiCopy.this.storage.node.does.not.support.directory.download.9454c3ca"));
  }

  if (!supportsRemoteTar(entry.storageNode)) throw new ValidationError(t("backend.storage.archiveNeedsLinuxSsh", locale));

  // Never echo resolveStorageSshCredentials' internal failure text to the
  // client (it can embed host/credential details); answer with the stable
  // translated copy instead. The previous code also leaked whatever the
  // resolver threw wrapped in a 400 ValidationError.
  let credentials: Awaited<ReturnType<typeof resolveStorageSshCredentials>>;
  try {
    credentials = resolveStorageSshCredentials(entry.storageNode);
  } catch {
    throw new ValidationError(
      t("backend.storageHardening.storage.missingConnectionCredentials", locale),
    );
  }
  if (credentials.agentServerId && !credentials.privateKey && !credentials.password) {
    throw new ValidationError(
      apiCopy("apiCopy.pure.agent.nodes.require.target.direct.access.or.an.ssh.fallback.3c9ade65"),
    );
  }

  let client: Client | null = null;
  try {
    const remotePath = await assertRemotePathContained(
      credentials,
      entry.storageNode.basePath,
      normalizeRemoteTargetPath(entry.storageNode.basePath, entry.relativePath),
    );
    client = await connectArchiveSsh({
      host: credentials.host,
      // A customer-origin server is dialled at its re-validated public address, as every other storage read
      // does (file-content, share and media streams): left out, the archive's SSH dial resolved the stored
      // hostname afresh, so a name that later pointed at a loopback or intranet address was connected to.
      pinCustomerHost: credentials.pinCustomerHost,
      port: credentials.port,
      username: credentials.username,
      hostKeySha256: credentials.hostKeySha256,
      agentServerId: credentials.agentServerId,
      privateKey: credentials.privateKey,
      passphrase: credentials.passphrase,
      password: credentials.password,
      enforceHostKeyPin: true,
      readyTimeout: 15000,
      timeout: 10000,
    });
    const archiveClient = client;
    const stream = await openManagedArchive({
      storageNodeId: entry.storageNode.id, relativePath: entry.relativePath, signal,
      open: (excluded) => streamRemoteTarGz(archiveClient, entry.storageNode, remotePath, excluded),
    });
    closeSshClientOnStreamEnd(stream, client);
    client = null;
    return archiveStreamResponse(stream, archiveName);
  } catch (error) {
    client?.end();
    if (error instanceof ValidationError) throw error;
    logger.error("archive download failed", error, { nodeId: entry.storageNode.id });
    return NextResponse.json(toClientStorageError("Directory archive download failed"), { status: 502 });
  }
}
