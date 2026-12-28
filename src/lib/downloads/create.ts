import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { tokenAuditDetail, verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { teamCreateData } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { downloadSourceLabel, withoutDownloadUrls } from "@/lib/text/download-source";
import {
  STORAGE_ACCESS_DENIED_REASONS,
  assertStorageAccess,
  largestAllowedWrite,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { storageDriverCapabilities } from "@/lib/storage/client";
import { directEndpointIdentity } from "./direct-identity";
import { enqueueDownloadExecutionJob } from "./execution-worker";
import { lockDownloadRetry, type DownloadRetry } from "./retry";
import { DownloadOutcomeError } from "./outcome-error";
import { deriveDownloadFileNameFromUrl, isMagnetLink, normalizeDownloadFileName } from "./helpers";
import { assertDownloadSourceUrlSafe, linkReachesServerItself, type DownloadSourceResolution } from "./source-url";
import { getDownloadTargetRelativePath, resolveDownloadTargetPath } from "./target-path";
import { downloadWriteCapacity } from "./write-capacity";

/**
 * Upper bound for one batch request. Every URL costs a DNS resolution
 * (assertDownloadSourceUrlSafe), a downloadTask row and a durable job — an
 * unbounded array would hold the request open arbitrarily long and flood the
 * job table from a single call. The UI submits batches well below this.
 */
const MAX_BATCH_URLS = 50;

const newDownloadSchema = z.object({
  url: z.string().url(t("apiDownloads.urlInvalid", "en")),
  storageNodeId: z.string().min(1).optional(),
  serverId: z.string().min(1, t("apiDownloads.missingServerId", "en")),
  targetPath: z.string().min(1, t("apiDownloads.missingTargetPath", "en")),
  fileName: z.string().optional(),
  category: z.string().optional(),
  maxSpeedKb: z.number().int().min(0).max(10_000_000).optional(),
  isBatch: z.boolean().optional(),
  batchUrls: z.array(z.string().trim().min(1).max(2048)).max(MAX_BATCH_URLS, "Too many URLs in one batch request").optional(),
});

// Reject ambiguous requests even when all the fields for an ordinary creation are present.
export const postDownloadSchema = newDownloadSchema.extend({ retryTaskId: z.never().optional() })
  .or(z.strictObject({ retryTaskId: z.string().trim().min(1) }));

/** One job per distinct HTTP URL. A magnet can only run as a single relay task. */
export function planDownloads(source: z.infer<typeof newDownloadSchema> | DownloadRetry) {
  const body: z.infer<typeof newDownloadSchema> = "body" in source ? source.body : source;
  const urls = body.isBatch && body.batchUrls?.length ? Array.from(new Set(body.batchUrls)) : [body.url];
  const hasMagnet = urls.some(isMagnetLink);
  if (urls.length > 1 && hasMagnet) return null;
  return { body, urls, hasMagnet, retry: "body" in source ? source : undefined };
}

async function resolveDownloadSources(urls: string[]) {
  const sourceResolutions = new Map<string, DownloadSourceResolution>();
  // A link stored differently from how it was pasted: a magnet with its unsafe trackers dropped.
  const storedUrls = new Map<string, string>();
  for (const url of urls) {
    const validation = await assertDownloadSourceUrlSafe(url);
    if (!validation.ok) {
      throw new DownloadOutcomeError("INVALID_INPUT", validation.reason);
    }
    if (validation.resolution) {
      sourceResolutions.set(url, validation.resolution);
    }
    if (validation.url && validation.url !== url) storedUrls.set(url, validation.url);
  }
  return { sourceResolutions, storedUrls };
}

export async function createDownloadTasks(
  session: SessionPayload,
  { body, urls, hasMagnet, retry }: NonNullable<ReturnType<typeof planDownloads>>,
  locale: Locale,
) {
  const { serverId, targetPath, fileName, category, maxSpeedKb, isBatch } = body;
  const isHttpBatch = urls.length > 1;
  const { sourceResolutions, storedUrls } = await resolveDownloadSources(urls);

  const server = await prisma.server.findUnique({
    where: { id: serverId },
    include: { sshKey: true, storageNode: true, agentFileShares: { orderBy: { storageNodeId: "asc" }, select: { node: true, rootIdentity: true } } },
  });
  if (!server) throw new NotFoundError(t("apiDownloads.serverNotFound", locale));
  const agentDrives = server.managementMode === "AGENT"
    ? (server.agentFileShares ?? []).map(share => share.node).filter(node =>
        storageDriverCapabilities[node.driver].serverBinding === "file-share" && node.teamId === server.teamId)
    : [];
  const storageNode = body.storageNodeId
    ? [server.storageNode, ...agentDrives].find(node => node?.id === body.storageNodeId)
    : server.storageNode ?? (agentDrives.length === 1 ? agentDrives[0] : null);
  if (!storageNode) {
    throw new DownloadOutcomeError("INVALID_INPUT", t(agentDrives.length ? "apiDownloads.selectDrive" : "apiDownloads.serverMissingStorage", locale));
  }
  const isFileShare = storageDriverCapabilities[storageNode.driver].serverBinding === "file-share";
  const agentRootIdentity = server.agentFileShares?.find(share => share.node.id === storageNode.id)?.rootIdentity;
  const directEndpoint = isFileShare ? null : directEndpointIdentity(server);
  if (retry) {
    const rootChanged = (isFileShare ? agentRootIdentity : null) !== retry.agentRootIdentity;
    if (rootChanged || directEndpoint !== retry.directEndpoint || storageNode.basePath !== retry.basePath || server.teamId !== retry.teamId) {
      throw new DownloadOutcomeError("CONFLICT", t("apiDownloads.retryUnavailable", locale));
    }
  }
  if (!isFileShare && !server.sshKey && !server.password && (server.managementMode !== "AGENT" || hasMagnet))
    throw new DownloadOutcomeError("INVALID_INPUT", t("apiDownloads.serverMissingCredentials", locale));

  let resolvedTargetPath: string;
  let targetRelativePath: string;
  try {
    resolvedTargetPath = resolveDownloadTargetPath(
      storageNode.basePath,
      targetPath,
      // A retry takes its absolute path from the stored task. Members enter paths inside the drive.
      { nodeRelative: !retry && !sessionHasPermission(session, "storage:manage-node") },
    );
    targetRelativePath = getDownloadTargetRelativePath(
      storageNode.basePath,
      resolvedTargetPath,
    );
  } catch (error) {
    throw new DownloadOutcomeError("INVALID_INPUT", getErrorMessage(error, t("apiDownloads.invalidTargetPath", locale)));
  }

  const accessDecision = await assertStorageAccess({
    session,
    storageNodeId: storageNode.id,
    relativePath: targetRelativePath,
    operation: "write",
  });
  if (!accessDecision.allowed) {
    throw new DownloadOutcomeError("FORBIDDEN", storageAccessDeniedCopy(accessDecision.reason, locale));
  }
  let safeFileName: string | null;
  try {
    safeFileName = normalizeDownloadFileName(fileName);
  } catch (error) {
    throw new DownloadOutcomeError("INVALID_INPUT", getErrorMessage(error, t("apiDownloads.invalidFileName", locale)));
  }

  const relayMode = hasMagnet || isFileShare;
  if (!relayMode) {
    for (const url of urls) {
      if (await linkReachesServerItself(url, sourceResolutions.get(url), server.host)) {
        throw new DownloadOutcomeError("INVALID_INPUT", t("apiDownloads.source.serverOwnAddress", locale, { server: server.name }));
      }
    }
  }

  for (const taskUrl of urls) {
    const name = (!isHttpBatch && safeFileName) || (isMagnetLink(taskUrl) ? null : deriveDownloadFileNameFromUrl(taskUrl) || "download");
    // The size is only known as the download runs, where the worker holds
    // it to these limits; a destination with no room at all is refused now.
    const capacity = await downloadWriteCapacity({
      session,
      storageNodeId: storageNode.id,
      relativePath: targetRelativePath,
    }, name);
    if (largestAllowedWrite(capacity) === BigInt(0) && !("replacing" in capacity)) {
      throw new DownloadOutcomeError("FORBIDDEN", storageAccessDeniedCopy(STORAGE_ACCESS_DENIED_REASONS.quotaExceeded, locale));
    }
  }
  // A download lands on exactly one server, so in the all-customers view it is recorded under that
  // server's customer instead of asking for one to be chosen first. A server without a customer still
  // needs the choice (teamCreateData refuses).
  const downloadTeamId = session.currentTeamId ?? server.teamId ?? teamCreateData(session).teamId ?? null;

  if (isFileShare && !agentRootIdentity?.startsWith("v2:")) {
    throw new DownloadOutcomeError("CONFLICT", t("backend.fileAgent.unavailable", locale));
  }
  const createdTaskIds: string[] = [];
  const apiTokenId = verifiedBearerTokenId(session) ?? undefined;
  // Each URL commits its task and executor together. Earlier batch items keep their own jobs.
  let dispatchError: string | null = null;

  for (const taskUrl of urls) {
    const taskFileName = isHttpBatch ? null : safeFileName;
    let task;
    try {
      task = await prisma.$transaction(async tx => {
        if (retry) await lockDownloadRetry(tx, session, retry, targetRelativePath, locale);
        const row = await tx.downloadTask.create({
          select: { id: true, jobId: true },
          data: {
            url: storedUrls.get(taskUrl) ?? taskUrl,
            serverId,
            ...(isFileShare ? { agentStorageNodeId: storageNode.id, agentRootIdentity } : { directStorageNodeId: storageNode.id }),
            // Keep the verified destination through queueing, including a cancellation before the first claim.
            ...(!relayMode && { transferManifest: { directEndpoint, phase: "queued", cleanupComplete: true } }),
            targetPath: resolvedTargetPath,
            fileName: taskFileName,
            status: "PENDING",
            progress: relayMode ? encodeStructuredMessage({ code: "apiDownloads.progressRelay" }) : encodeStructuredMessage({ code: "apiDownloads.progressDirect" }),
            relayMode,
            createdBy: session.userId,
            category: category || null,
            maxSpeedKb: maxSpeedKb || null,
            isBatch: isBatch ?? false,
            teamId: downloadTeamId,
          },
        });
        await enqueueDownloadExecutionJob({
          mode: relayMode ? "aria2_relay" : "direct", taskId: row.id, previousJobId: row.jobId, userId: session.userId, apiTokenId,
          teamId: downloadTeamId, serverId, storageNodeId: storageNode.id, sourceResolution: sourceResolutions.get(taskUrl),
          retryTaskId: retry?.taskId,
        }, tx);
        return row;
      });
      createdTaskIds.push(task.id);
      const { publishOperationTasksUpdated } = await import("@/lib/notification/operation-task-events");
      publishOperationTasksUpdated({
        source: "download",
        teamId: downloadTeamId,
        ownerUserId: session.userId,
        storageNodeId: storageNode.id,
        targetPath: targetRelativePath,
      });
    } catch (error) {
      if (error instanceof DownloadOutcomeError) throw error;
      dispatchError = withoutDownloadUrls(getErrorMessage(error, t("apiDownloads.enqueueFailed", locale)), taskUrl);
      logError("[DownloadAPI] Download transaction failed", dispatchError);
      break;
    }

    await auditUserAction(session.userId, "download.create", {
      ...tokenAuditDetail(session),
      url: downloadSourceLabel(taskUrl),
      serverId,
      targetPath: withoutDownloadUrls(resolvedTargetPath),
      taskId: task.id,
      ...(retry && { retryTaskId: retry.taskId }),
      relayMode,
      category: withoutDownloadUrls(category ?? ""),
      isBatch: isBatch ?? false,
    }, undefined, downloadTeamId);
  }

  if (dispatchError) {
    await auditUserAction(session.userId, "download.dispatch_failed", {
      ...tokenAuditDetail(session),
      serverId,
      taskId: null,
      taskIds: [],
      succeededTaskIds: createdTaskIds,
      errorMessage: dispatchError,
      relayMode,
      isBatch: isBatch ?? false,
    }, undefined, downloadTeamId);
    const message = t("apiDownloads.createFailedWithMessage", locale, { message: dispatchError });
    throw new DownloadOutcomeError("INTERNAL_ERROR", message, {
      error: message,
      code: "DOWNLOAD_DISPATCH_FAILED",
      taskIds: [],
      succeededTaskIds: createdTaskIds,
      ...(retry ? {} : { remainingUrls: urls.slice(createdTaskIds.length) }),
    });
  }

  return {
    success: true,
    taskId: createdTaskIds[0],
    taskIds: createdTaskIds,
    count: createdTaskIds.length,
    relayMode,
  };
}
