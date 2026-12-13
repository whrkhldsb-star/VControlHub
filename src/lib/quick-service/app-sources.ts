import { auditUserAction } from "@/lib/auth/audit-log";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { isUniqueViolation, prisma } from "@/lib/db";
import { BusinessError, ConflictError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { normalizePublicHttpUrl } from "@/lib/storage/direct-access-url";
import { getRemoteApps, syncAllSources, syncSource } from "./app-source-sync";
import { serviceCatalogView } from "./catalog-view";
import { listQuickServices } from "./service";

export async function listAppSources(includeApps: boolean, cursor?: string) {
  const sources = await prisma.appSource.findMany({
    orderBy: [{ name: "asc" }, { id: "asc" }],
    ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    take: 51,
  });
  const nextCursor = sources.length > 50 ? sources[49]!.id : null;
  const remoteApps = includeApps ? await getRemoteApps() : [];
  const installed = await listQuickServices();
  return { sources: sources.slice(0, 50), nextCursor, ...serviceCatalogView(installed, remoteApps, "sources") };
}

export async function createAppSource(input: { name: string; displayName: string; url: string; type: string }) {
  const url = normalizePublicHttpUrl(input.url);
  try {
    return await prisma.appSource.create({
      data: { name: input.name, displayName: input.displayName, url, type: input.type },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(apiCopy("apiCopy.source.name.already.exists.69c17e32"));
    throw error;
  }
}

export async function syncAppSources(userId: string, sourceId?: string) {
  if (sourceId) {
    const result = await syncSource(sourceId);
    await auditUserAction(userId, "app-source.sync", { sourceId, mode: "single" }, undefined, null);
    return { result };
  }

  // Two overlapping syncs would upsert the same rows against each other.
  const release = await tryAcquireAdvisoryLock("app-source-sync", "all");
  if (!release) throw new BusinessError(t("backend.appSource.syncInProgress"), undefined, 409);
  try {
    const results = await syncAllSources();
    await auditUserAction(userId, "app-source.sync", {
      mode: "all", resultCount: Array.isArray(results) ? results.length : null,
    }, undefined, null);
    return { results };
  } finally {
    await release();
  }
}

export async function setAppSourceEnabled(id: string, enabled: boolean) {
  const toggled = await prisma.appSource.updateMany({ where: { id }, data: { enabled } });
  if (!toggled.count) throw new NotFoundError(t("backend.app-source.sourceNotFound"));
}

export async function deleteAppSource(id: string) {
  const deleted = await prisma.appSource.deleteMany({ where: { id } });
  if (!deleted.count) throw new NotFoundError(t("backend.app-source.sourceNotFound"));
}
