import { createHash } from "node:crypto";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { NotFoundError } from "@/lib/errors";
import { getFilesListing } from "@/lib/files/listing-service";
import { readListFilesAddress } from "@/lib/files/schema";
import { getStorageFormOptions } from "@/app/storage/actions-form-options";
import { scheduleStorageNodeHealthProbe } from "@/lib/storage/health";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { FilesBrowserSpa } from "./files-browser-spa";
import { PageShell, PageHeader } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";
import { StorageNodeManager } from "./storage-node-manager";
import { FilesSubpageNav } from "./files-subpage-nav";

export const dynamic = "force-dynamic";

/**
 * What a reader may see of a storage node. The node dialog sent everyone who can read files the node's host,
 * port, account, root path and WebDAV address, while `/api/storage/nodes` already gave them a trimmed list:
 * they get the name, type, health and file count; the connection stays with whoever manages nodes.
 */
function withoutConnectionDetails(node: Awaited<ReturnType<typeof getFilesListing>>["nodes"][number], description: string) {
  return {
    id: node.id, name: node.name, driver: node.driver, teamName: node.teamName, isDefault: node.isDefault,
    fileCount: node.fileCount, healthStatus: node.healthStatus, lastHealthCheckAt: node.lastHealthCheckAt,
    lastHealthLatencyMs: node.lastHealthLatencyMs, basePath: "", connectionSummary: "", connectionHidden: true,
    directAccess: { mode: node.directAccess.mode, description, href: null },
  };
}

/**
 * The listing an address asks for. A link kept from before its storage node or folder was deleted (with a server its
 * own node goes as well) opens on what is still there instead of the error page: the node, or else all files.
 */
async function openListing(session: Parameters<typeof getFilesListing>[0], asked: ReturnType<typeof readListFilesAddress>) {
  const attempts = [asked, ...(asked.nodeId && asked.path ? [readListFilesAddress({ nodeId: asked.nodeId })] : []), readListFilesAddress({})];
  for (const [index, query] of attempts.entries()) {
    try {
      return { ...(await getFilesListing(session, query)), gone: index > 0 };
    } catch (error) {
      if (!(error instanceof NotFoundError) || index === attempts.length - 1) throw error;
    }
  }
  throw new NotFoundError();
}

type FilesPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function FilesPage({ searchParams }: FilesPageProps) {
  const session = await requirePagePermission("storage:read", {
    redirectTo: "/files",
  });
  const locale = await getServerLocale();
  const canManageNodes = sessionHasPermission(session, "storage:manage-node");
  const query = readListFilesAddress((await searchParams) ?? {});
  // The node cards show each node's health. Its only automatic refresh was
  // the signed-in /status page: production nodes still read "checked
  // 10-04" weeks later, so a node that went down kept showing healthy.
  // Fire-and-forget; only nodes not checked in five minutes are probed.
  scheduleStorageNodeHealthProbe();
  const [{ listing: initialData, nodes, gone }, formOptions] = await Promise.all([
    openListing(session, query),
    canManageNodes
      ? getStorageFormOptions()
      : Promise.resolve({ servers: [], nodes: [] }),
  ]);
  const browserSnapshotKey = createHash("sha256")
    .update(
      JSON.stringify({
        nodeId: initialData.nodeIdFilter,
        path: initialData.currentPath,
        page: initialData.pagination.page,
        query: initialData.searchQuery,
        scope: initialData.searchScope,
        team: session.currentTeamId,
        user: session.userId,
        pageSize: initialData.pagination.pageSize,
      }),
    )
    .digest("base64url");

  const manageDrives = (
    <StorageNodeManager
      nodes={canManageNodes ? nodes : nodes.map(node => withoutConnectionDetails(node, t("filesPage.managedDrive", locale)))}
      servers={formOptions.servers}
      canManageNodes={canManageNodes}
    />
  );
  return (
    <PageShell>
      <PageHeader
        eyebrow={t("filesPage.eyebrow", locale)}
        title={t("filesPage.title", locale)}
        description={t("filesPage.description", locale)}
      >
        {manageDrives}
      </PageHeader>
      <FilesSubpageNav recycleBinCount={initialData.stats.deletedEntries} />
      {gone ? <Notice tone="warning" className="mb-4">{t("filesPage.linkGone", locale)}</Notice> : null}
      <FilesBrowserSpa key={browserSnapshotKey} initialData={initialData} manageDrives={manageDrives} />
    </PageShell>
  );
}
