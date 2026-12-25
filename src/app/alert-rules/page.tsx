import { requirePagePermission } from "@/lib/auth/page-guard";
import { requireSession } from "@/lib/auth/require-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { hasAlertOnCallDuty } from "@/lib/alert/incidents";
import { ensureDefaultAlertRules, listAlertRules, listPlatformRulesBehind } from "@/lib/alert/service";
import { defaultAlertEscalationMinutes } from "@/lib/alert/rule-defaults";
import { toAlertRuleDto } from "@/lib/alert/rule-dto";
import { firstSearchParam } from "@/lib/http/first-search-param";
import { listServerProfiles } from "@/lib/server/service";
import { listPlaybooks } from "@/lib/playbook/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { withServerActionLocale } from "@/lib/i18n/server-locale";

import { AlertRuleListClient } from "./alert-rule-list-client";
import { PageShell } from "@/components/page-shell";

export const dynamic = "force-dynamic";

type AlertRulesPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function AlertRulesPage({ searchParams }: AlertRulesPageProps) {
  const session = await requireSession("/alert-rules");
  const canManage = sessionHasPermission(session, "notification:manage");
  // A rule's on-call accounts are paged with a link to this page. Without the permission they get the
  // incidents of those rules, to read and acknowledge; the rules themselves stay with the alert managers.
  const onCallOnly = !canManage && await hasAlertOnCallDuty(session);
  if (!canManage && !onCallOnly) {
    // Neither: the ordinary refusal, naming the permission that manages this page.
    await requirePagePermission("notification:manage", { redirectTo: "/alert-rules" });
  }
  const canManageSettings = sessionHasPermission(session, "user:manage");
  const canReadServers = sessionHasPermission(session, "server:read");
  const canReadHealth = sessionHasPermission(session, "health:read");
  const canReadPlaybooks = sessionHasPermission(session, "playbook:read");
  const locale = await getServerLocale();
  // `?incident=<id>` is where an alert notification points: the list opens on that incident.
  const focusIncidentId = firstSearchParam((await searchParams)?.incident)?.trim().slice(0, 128) || null;

  if (canManage) {
    // The starter rules are named in the language of whoever opens the page first.
    await withServerActionLocale(() => ensureDefaultAlertRules(session));
  }

  const [rules, servers, playbooks, defaultEscalationMinutes, platformRules] = canManage
    ? await Promise.all([
        listAlertRules(session),
        canReadServers ? listServerProfiles(session) : Promise.resolve([]),
        canReadPlaybooks ? listPlaybooks(session) : Promise.resolve([]),
        defaultAlertEscalationMinutes(),
        listPlatformRulesBehind(session),
      ])
    : [[], [], [], 0, []];

  // The same shape the API answers with, so that a list refreshed from the API is the list rendered here.
  const serialized = rules.map(toAlertRuleDto);

  const serverOptions = servers.map((s) => ({ id: s.id, name: s.name }));
  const playbookOptions = playbooks.map((p) => ({ id: p.id, name: p.name, enabled: p.enabled }));

  return (
    <PageShell>
      <AlertRuleListClient
        key={focusIncidentId ?? "list"}
        header={{
          eyebrow: t("alertRulesPage.eyebrow", locale),
          title: t("alertRulesPage.title", locale),
          description: t(canManage ? "alertRulesPage.desc" : "alertRulesPage.onCall.desc", locale),
        }}
        rules={serialized}
        servers={serverOptions}
        platformRules={platformRules.map(toAlertRuleDto)}
        defaultEscalationMinutes={defaultEscalationMinutes}
        playbooks={playbookOptions}
        canManage={canManage}
        onCallOnly={onCallOnly}
        canUsePlatformChannels={isGlobalTeamManager(session)}
        focusIncidentId={focusIncidentId}
        canManageSettings={canManageSettings}
        canReadPlaybooks={canReadPlaybooks}
        canReadHealth={canReadHealth}
      />
    </PageShell>
  );
}
