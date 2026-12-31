import { readableBoundDriveIds } from "@/lib/server/inventory";
import { listDownloadDestinations } from "@/lib/downloads/destinations";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { DownloadsClient } from "./downloads-client";
import { PageShell, PageHeader } from "@/components/page-shell";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { firstSearchParam } from "@/lib/http/first-search-param";
import { downloadTaskHref } from "@/lib/ui/deep-links";

export const dynamic = "force-dynamic";

export default async function DownloadsPage({ searchParams }: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const taskId = firstSearchParam((await searchParams)?.taskId);
  const session = await requirePagePermission("storage:read", { redirectTo: taskId ? downloadTaskHref(taskId) : "/downloads" });
  const locale = await getServerLocale();
  const canManage = sessionHasPermission(session, "storage:write");
  // The global aria2 limit is platform-wide; PATCH requires a platform-level manager.
  const canManageNode = isGlobalTeamManager(session) && sessionHasPermission(session, "storage:manage-node");

  const serverList = await listDownloadDestinations(session, await readableBoundDriveIds(session), locale);

  return (
    <PageShell>
      <PageHeader
        eyebrow={t("downloadsPage.header.eyebrow", locale)}
        title={t("downloadsPage.header.title", locale)}
        description={t(canManage ? "downloadsPage.header.description" : "downloadsPage.header.descriptionReadOnly", locale)}
      />
      <DownloadsClient
        key={JSON.stringify([session.userId, session.currentTeamId])}
        servers={serverList}
        canManage={canManage}
        canManageNode={canManageNode}
        shareIdentity={sessionHasPermission(session, "share:create")
          ? { expectedUserId: session.userId, expectedTeamId: session.currentTeamId }
          : undefined}
      />
    </PageShell>
  );
}
