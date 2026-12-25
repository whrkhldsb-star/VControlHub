import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { listTemplatePage } from "@/lib/command-template/service";

import { TemplateListClient } from "./template-list-client";
import { PageShell } from "@/components/page-shell";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";
import { serializeTemplateForViewer } from "@/lib/command-template/visibility";

export const dynamic = "force-dynamic";

export default async function CommandTemplatesPage() {
  const session = await requirePagePermission("command:read", { redirectTo: "/templates" });
  const canCreate = sessionHasPermission(session, "command:create");
  const canDeploy = sessionHasPermission(session, "deploy:run");
  const canReadServers = sessionHasPermission(session, "server:read");
  const canManageSnippets = sessionHasPermission(session, "snippet:manage");
  const canReadDeployments = sessionHasPermission(session, "deploy:read");
  const locale = await getServerLocale();

  const page = await listTemplatePage(session);

  // Another author's command is withheld from a reader who is not an approver (bodyHidden says so), and each
  // template says whether this reader may change it (canEdit).
  const serialized = page.rows
    .map((row) => localizeBuiltinTemplate(row, (key) => t(key, locale)))
    .map((row) => serializeTemplateForViewer(row, session));

  return (
    <PageShell>
      <TemplateListClient
        header={{ eyebrow: t("templatesPage.eyebrow", locale), title: t("templatesPage.title", locale), description: t("templatesPage.desc", locale) }}
        templates={serialized} canCreate={canCreate} canDeploy={canDeploy} canReadServers={canReadServers}
        truncated={page.truncated} listLimit={page.limit} listTotal={page.total}
        canManageSnippets={canManageSnippets} canReadDeployments={canReadDeployments} locale={locale} />
    </PageShell>
  );
}
