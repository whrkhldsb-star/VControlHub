import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { PageShell, PageHeader } from "@/components/page-shell";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { QuickServicesClient } from "./quick-services-client";

export const dynamic = "force-dynamic";

/** A service slug or a job task id from the address: anything else is ignored, never shown. */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const TASK_PATTERN = /^job:[A-Za-z0-9_-]{1,64}$/;

export default async function QuickServicesPage({ searchParams }: { searchParams?: Promise<{ server?: string | string[]; service?: string; reveal?: string; failed?: string | string[]; task?: string | string[] }> }) {
  // Every quick-service action needs docker:manage; without it the page
  // would only render buttons whose requests the API refuses.
  const session = await requirePagePermission("docker:manage", { redirectTo: "/quick-services" });
  const query = await searchParams;
  const requested = query?.server;
  const server = Array.isArray(requested) ? requested[0] : requested;
  const locale = await getServerLocale();
  // The failure notice of an install links here with the app and its job: the page then says why it failed.
  const failed = Array.isArray(query?.failed) ? query.failed[0] : query?.failed;
  const task = Array.isArray(query?.task) ? query.task[0] : query?.task;
  const failedInstall = failed && SLUG_PATTERN.test(failed)
    ? { slug: failed, taskId: task && TASK_PATTERN.test(task) ? task : null }
    : null;

  return (
    <PageShell>
      <PageHeader eyebrow={t("qsPage.eyebrow", locale)} title={t("qsPage.title", locale)} description={t("qsPage.description", locale)} />
      <QuickServicesClient
        key={JSON.stringify([session.userId, session.currentTeamId])}
        reveal={typeof query?.reveal === "string" && typeof query.service === "string"
          ? { token: query.reveal, slug: query.service } : null}
        requestedServer={server}
        canManage
        canManageHubHost={isGlobalTeamManager(session)}
        canReadTasks={sessionHasPermission(session, "task:read")}
        canReadServers={sessionHasPermission(session, "server:read")}
        failedInstall={failedInstall}
      />
    </PageShell>
  );
}
