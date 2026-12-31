import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere, activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { assertStorageAccess, buildDirectAccessStrategy } from "@/lib/storage";
import { storageDriverCapabilities, type StorageDriverName } from "@/lib/storage/client";
import { resolveDownloadView } from "./destination";
import { deriveDownloadFileNameFromUrl, isMagnetLink } from "./helpers";
import { getDownloadTargetRelativePath } from "./target-path";
import { parseTransferManifest } from "./transfer-manifest";

export function taskTargetRelativePath(task: { targetPath: string | null; server?: { storageNode?: { basePath: string } | null } | null }) {
  const storageNode = task.server?.storageNode;
  if (!storageNode || !task.targetPath) return null;
  try {
    return getDownloadTargetRelativePath(storageNode.basePath, task.targetPath);
  } catch {
    return null;
  }
}

export function taskCompletedFileRelativePath(task: {
  url: string;
  targetPath: string | null;
  fileName: string | null;
  transferManifest?: unknown;
  server?: { storageNode?: { basePath: string } | null } | null;
}) {
  const storageNode = task.server?.storageNode;
  let fileName = task.fileName || deriveDownloadFileNameFromUrl(task.url);
  if (isMagnetLink(task.url)) {
    // Older tasks may have stored a display name that was never published.
    try {
      const files = parseTransferManifest(task.transferManifest)?.files;
      fileName = files?.length === 1 ? files[0]!.name : null;
    } catch { return null; }
  }
  if (!storageNode || !task.targetPath || !fileName) return null;
  try {
    return getDownloadTargetRelativePath(
      storageNode.basePath,
      `${task.targetPath.replace(/\/$/, "")}/${fileName}`,
    );
  } catch {
    return null;
  }
}

export function taskDownloadAccess(task: {
  locale?: Locale;
  viewConnection?: boolean;
  destinationChanged: boolean;
  url: string;
  status: string;
  targetPath: string | null;
  fileName: string | null;
  transferManifest?: unknown;
  relayMode: boolean | null;
  server?: {
    storageNode?: {
      id: string;
      basePath: string;
      driver?: StorageDriverName | null;
      host?: string | null;
      port?: number | null;
      directAccessMode?: "PROXY" | "DIRECT" | "AUTO" | null;
      publicBaseUrl?: string | null;
      directAccessExpiresSeconds?: number | null;
    } | null;
  } | null;
}) {
  if (task.status !== "COMPLETED" || task.destinationChanged) return null;
  const storageNode = task.server?.storageNode;
  const locale = task.locale ?? "zh";
  const relativePath = taskCompletedFileRelativePath(task);
  if (!storageNode || !relativePath) return null;

  const driver = storageNode.driver ?? "LOCAL";
  const capabilities = storageDriverCapabilities[driver];
  const strategy = buildDirectAccessStrategy({
    driver,
    nodeId: storageNode.id,
    host: storageNode.host,
    port: storageNode.port,
    relativePath,
    directAccessMode: storageNode.directAccessMode,
    publicBaseUrl: storageNode.publicBaseUrl,
    directAccessExpiresSeconds: storageNode.directAccessExpiresSeconds,
  });

  const href = strategy.href
    ? `${strategy.href}${strategy.href.includes("?") ? "&" : "?"}download=1`
    : null;
  if (!href) return null;

  const isDirect = strategy.mode === "direct-url";
  const host = storageNode.host ?? "unknown";
  const port = storageNode.port ?? 22;
  const statusLabel = isDirect ? t("apiDownloads.statusLabelDirect", locale) : t("apiDownloads.statusLabelRelay", locale);
  const description = task.viewConnection === false ? statusLabel
    : capabilities.serverBinding === "file-share" ? strategy.description : !capabilities.supportsDirectAccess
    ? t("downloadsPage.access.localDesc", locale)
    : isDirect
      ? t(storageNode.directAccessMode === "AUTO" ? "downloadsPage.access.directAutoDesc" : "downloadsPage.access.directModeDesc", locale, { host, port })
      : t("downloadsPage.access.relayDesc", locale, { host, port });
  return {
    mode: strategy.mode,
    fileName: relativePath.split("/").at(-1)!,
    transport: isDirect ? "direct" as const : "relay" as const,
    href,
    fallbackHref: "fallbackHref" in strategy && strategy.fallbackHref
      ? `${strategy.fallbackHref}${strategy.fallbackHref.includes("?") ? "&" : "?"}download=1`
      : null,
    label: t("apiDownloads.label", locale),
    statusLabel,
    description,
  };
}

async function canAccessDownloadTask(input: {
  session: SessionPayload;
  task: {
    targetPath: string | null;
    server?: { storageNode?: { id: string; basePath: string } | null } | null;
  };
  operation: "write" | "delete";
}) {
  const storageNode = input.task.server?.storageNode;
  if (!storageNode) return false;
  const relativePath = taskTargetRelativePath(input.task);
  if (relativePath === null) return false;
  const decision = await assertStorageAccess({
    session: input.session,
    storageNodeId: storageNode.id,
    relativePath,
    operation: input.operation,
  });
  return decision.allowed;
}

/** Both control and cancellation require connect access to the server and a grant on the selected drive. */
export async function requireDownloadTask(session: SessionPayload, taskId: string, operation: "write" | "delete", locale: Locale) {
  const row = await prisma.downloadTask.findFirst({
    where: { id: taskId, ...activeCustomerTeamWhere(session), server: serverTeamWhere(session, "connect") },
    include: { server: { include: { sshKey: true, storageNode: true, agentFileShares: { select: { node: true, rootIdentity: true } } } } },
  });
  if (!row) throw new NotFoundError(t("apiDownloads.taskNotFound", locale));
  const task = resolveDownloadView(row);
  if (!(await canAccessDownloadTask({ session, task, operation }))) {
    throw new ForbiddenError(t(operation === "delete" ? "apiDownloads.noCancelPermission" : "apiDownloads.noControlPermission", locale));
  }
  return task;
}
