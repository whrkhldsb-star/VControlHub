import { firstSearchParam } from "@/lib/http/first-search-param";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { parseCommandOriginFilter } from "@/lib/command/filed-through";
import { OperationTaskListClient, type StartableTaskKind } from "./operation-task-list-client";
import { PageShell, PageHeader } from "@/components/page-shell";
import { ButtonLink } from "@/components/action-button";
import { getServerLocale, t } from "@/lib/i18n/translations";

export const dynamic = "force-dynamic";

export default async function OperationTasksPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const resolved = (await searchParams) ?? {};
  const redirectParams = new URLSearchParams();
  for (const key of ["task", "status", "type", "taskType", "sort", "q", "awaitingApproval", "source", "apiTokenId"] as const) {
    const value = firstSearchParam(resolved[key]);
    if (value) redirectParams.set(key, value);
  }
  const redirectQuery = redirectParams.toString();
  const session = await requirePagePermission("task:read", {
    redirectTo: redirectQuery ? `/operation-tasks?${redirectQuery}` : "/operation-tasks",
  });
  const canCreateCommands =
    sessionHasPermission(session, "command:create") &&
    sessionHasPermission(session, "server:read");
  const canReadCommands = sessionHasPermission(session, "command:read");
  const canReadDeployments = sessionHasPermission(session, "deploy:read");
  const canReadBackups = sessionHasPermission(session, "backup:read") && isGlobalTeamManager(session);
  const canReadDownloads = sessionHasPermission(session, "storage:read");
  const canReadAudit = sessionHasPermission(session, "audit:read");
  // The empty list names only what this account can start; one that can start none is told who makes tasks appear.
  const startableTaskKinds: StartableTaskKind[] = [
    ...(canCreateCommands ? ["command" as const] : []),
    ...(sessionHasPermission(session, "deploy:run") ? ["deployment" as const] : []),
    ...(canReadBackups && sessionHasPermission(session, "backup:create") ? ["backup" as const] : []),
    ...(sessionHasPermission(session, "storage:write") ? ["download" as const] : []),
  ];
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  const statusRaw = firstSearchParam(resolved.status) ?? "all";
  const taskTypeRaw = firstSearchParam(resolved.type) ?? firstSearchParam(resolved.taskType) ?? "all";
  const sortRaw = firstSearchParam(resolved.sort) ?? "recent";
  const qRaw = firstSearchParam(resolved.q)?.trim() ?? "";
  const awaitingApprovalRaw = firstSearchParam(resolved.awaitingApproval);
  const awaitingApproval = awaitingApprovalRaw === "1" || awaitingApprovalRaw === "true";
  const apiTokenId = firstSearchParam(resolved.apiTokenId)?.trim();
  const origin = parseCommandOriginFilter(firstSearchParam(resolved.source));
  const statusFilter =
    statusRaw === "attention"
      ? (["failed", "running", "pending"] as const)
      : statusRaw === "all"
        ? (awaitingApproval ? "pending" : undefined)
        : statusRaw.includes(",")
          ? statusRaw.split(",").map((s) => s.trim()).filter(Boolean)
          : statusRaw;
  const { tasks, counts, sourceSummary, failureSummary } = await listOperationTaskResult(
    {
      ...(statusFilter ? { status: statusFilter as never } : {}),
      ...(taskTypeRaw !== "all" ? { taskType: taskTypeRaw } : {}),
      ...(sortRaw !== "recent" ? { sort: sortRaw as never } : {}),
      ...(qRaw ? { q: qRaw } : {}),
      ...(awaitingApproval ? { awaitingApproval: true } : {}),
      ...(apiTokenId ? { apiTokenId } : {}),
      ...(origin ? { origin } : {}),
    },
    session,
  );
  return (
    <PageShell>
      <PageHeader
        eyebrow={t("operationTasksPage.eyebrow", locale)}
        title={tr("operationTasksPage.header.title")}
        description={tr("operationTasksPage.header.description")}
      >
        {canCreateCommands ? (
          <ButtonLink href="/commands" size="sm" variant="primary">
            {tr("operationTasksPage.action.runCommand")}
          </ButtonLink>
        ) : null}
      </PageHeader>
      <OperationTaskListClient
        initialTasks={tasks}
        initialCounts={counts}
        initialSourceSummary={sourceSummary}
        initialFailureSummary={failureSummary}
        canCreateCommands={canCreateCommands}
        canReadCommands={canReadCommands}
        canReadDeployments={canReadDeployments}
        canReadBackups={canReadBackups}
        canReadDownloads={canReadDownloads}
        canReadAudit={canReadAudit}
        startableTaskKinds={startableTaskKinds}
      />
    </PageShell>
  );
}
