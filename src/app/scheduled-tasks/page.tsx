import { canReadCommandBody } from "@/lib/command/visibility";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { listScheduledTaskPage } from "@/lib/scheduled-task/task-list";
import { listServerProfiles } from "@/lib/server/service";
import { listTemplates } from "@/lib/command-template/service";

import { ScheduledTaskListClient } from "./scheduled-task-list-client";
import { PageShell } from "@/components/page-shell";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";

export const dynamic = "force-dynamic";

export default async function ScheduledTasksPage() {
  const session = await requirePagePermission("command:read", { redirectTo: "/scheduled-tasks" });
  const locale = await getServerLocale();
  const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  const canCreate = sessionHasPermission(session, "command:create");
  const canManage = sessionHasPermission(session, "command:execute");
  const canApprove = sessionHasPermission(session, "command:approve");
  const canReadServers = sessionHasPermission(session, "server:read");
  const canReadPlaybooks = sessionHasPermission(session, "playbook:read");

  // The rows GET /api/scheduled-tasks refreshes and continues this list with.
  const [{ tasks, hasMore }, servers, templates] = await Promise.all([
    listScheduledTaskPage(session, { locale, t: tr }),
    canCreate && canReadServers ? listServerProfiles(session) : Promise.resolve([]),
    listTemplates(200, session).then((rows) => rows.map((row) => localizeBuiltinTemplate(row, (key) => t(key, locale)))),
  ]);

  const mayRead = (owner: string | null) => canReadCommandBody(session.userId, owner, canApprove);

  const serverOptions = servers.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, operatingSystem: s.operatingSystem }));
  const templateOptions = templates.filter(template => template.isBuiltin || mayRead(template.createdById)).map((template) => ({
    id: template.id,
    name: template.name,
    description: template.description,
    command: template.command,
    rollbackCommand: template.rollbackCommand,
    variables: template.variables,
    tags: template.tags,
  }));

  return (
    <PageShell>
      <ScheduledTaskListClient
        initialHasMore={hasMore}
        header={{ eyebrow: t("scheduledTasksPage.eyebrow", locale), title: tr("scheduledTasksPage.header.title"), description: tr(canCreate ? "scheduledTasksPage.header.description" : "scheduledTasksPage.header.descriptionReadOnly") }}
        tasks={tasks} servers={serverOptions} templates={templateOptions} canCreate={canCreate} canManage={canManage} canApprove={canApprove} canReadServers={canReadServers} canReadPlaybooks={canReadPlaybooks} />
    </PageShell>
  );
}
