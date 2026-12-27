"use client";

import { ActionButton } from "@/components/action-button";
import { AlertChannelUse } from "@/components/alert-channel-use";
import { LookInAllCustomers } from "@/components/look-in-all-customers";
import { Notice } from "@/components/ui-primitives";
import { Card, CountBadge, EmptyState, PageHeader, Section } from "@/components/page-shell";
import { useListEditor } from "@/lib/hooks/use-list-editor";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { useI18n } from "@/lib/i18n/use-locale";

import { AlertIncidentsSection } from "./alert-incidents-section";
import { AlertRuleCard } from "./alert-rule-card";
import type { AlertRule, PlaybookOption, ServerOption } from "./alert-rule-types";
import { AlertRulesGuide, AlertRulesHeaderActions, TestResultPanel } from "./alert-rules-sections";
import { CreateRuleForm } from "./create-rule-form";
import { DeleteRuleDialog } from "./delete-rule-dialog";
import { useAlertRuleActions } from "./use-alert-rule-actions";
import { useLeaveServerOut } from "./use-leave-server-out";
import { IconSiren } from "@/components/nav-icons";
import { PaginatedList } from "@/components/paginated-list";
import { UI_INPUT } from "@/lib/ui/classes";
import { metricLabel } from "./alert-rule-types";

type Props = {
  /** Page header; rendered here so the page's commands sit in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
  rules: AlertRule[];
  servers: ServerOption[];
  /** Platform rules that watch the selected customer's servers as well; they are listed under all customers. */
  platformRules?: AlertRule[];
  /** The escalation window a new rule starts with (the platform setting). */
  defaultEscalationMinutes: number;
  playbooks?: PlaybookOption[];
  canManage: boolean;
  /** Signed in without `notification:manage` but named on call: the incidents of those rules, and nothing else. */
  onCallOnly?: boolean;
  /** Mail, Telegram, WeChat and QQ deliver to the platform's own recipients: only its administrators may pick them. */
  canUsePlatformChannels?: boolean;
  /** `?incident=<id>` from an alert notification. */
  focusIncidentId?: string | null;
  canManageSettings?: boolean;
  canReadPlaybooks?: boolean;
  canReadServers?: boolean;
  canReadHealth?: boolean;
};

export function AlertRuleListClient({
  header,
  rules: initialRules,
  servers,
  platformRules = [],
  defaultEscalationMinutes,
  playbooks = [],
  canManage,
  onCallOnly = false,
  canUsePlatformChannels = true,
  focusIncidentId = null,
  canManageSettings = false,
  canReadPlaybooks = false,
  canReadServers = false,
  canReadHealth = false,
}: Props) {
  const { t } = useI18n();
  const { open: formOpen, editing: editingRule, panelRef, openNew, openEdit, close: closeForm } = useListEditor<AlertRule>();
  const {
    rules,
    incidents,
    incidentsLoading,
    incidentsLoaded,
    incidentStatus,
    setIncidentStatus,
    linkedId,
    incidentsHasMore,
    incidentsLoadingMore,
    loadMoreIncidents,
    resolveIncident,
    actionError,
    refreshError,
    testResult,
    busyAction,
    rulePendingDelete,
    setRulePendingDelete,
    refresh,
    loadIncidents,
    ackIncident,
    toggleRule,
    deleteRule,
    triggerNow,
    ensureDefaults,
    testRule,
  } = useAlertRuleActions({ initialRules, canManage, canViewIncidents: canManage || onCallOnly, focusIncidentId });
  const { state: { q: search }, setField: setFilter } = useUrlQueryState({ q: "" });
  const needle = search.trim().toLowerCase();
  const matching = rules.filter(rule => [rule.name, rule.metric, metricLabel(t, rule.metric), t(rule.enabled ? "alertRulesPage.state.enabled" : "alertRulesPage.state.paused")].some(s => s.toLowerCase().includes(needle)));

  const { leaveOut, leaveOutDialog } = useLeaveServerOut({
    // Not beside an open form, whose save would undo it.
    rules: canManage && !formOpen ? [...rules, ...platformRules] : [], canUsePlatformChannels,
    // A failed refresh says so on the page itself.
    onDone: () => void Promise.all([refresh(), loadIncidents()]),
  });

  return (
    <div className="flex flex-col gap-5">
      <DeleteRuleDialog
        rulePendingDelete={rulePendingDelete}
        busyAction={busyAction}
        error={actionError}
        setRulePendingDelete={setRulePendingDelete}
        deleteRule={deleteRule}
      />

      {leaveOutDialog}

      {header ? (
        <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="">
          <AlertRulesHeaderActions
            canManage={canManage}
            formOpen={formOpen}
            openNew={openNew}
            busyAction={busyAction}
            triggerNow={triggerNow}
          />
        </PageHeader>
      ) : null}
      {onCallOnly ? (
        <Notice tone="info" title={t("alertRulesPage.onCall.title")}>{t("alertRulesPage.onCall.body")}</Notice>
      ) : (
        <AlertRulesGuide canManageSettings={canManageSettings} canReadPlaybooks={canReadPlaybooks} canReadHealth={canReadHealth} />
      )}

      {canManage && canUsePlatformChannels ? <AlertChannelUse onlyUnused onChanged={() => void refresh()} /> : null}

      {/* While the delete question is open its failure is shown there, not behind it. */}
      {actionError && !rulePendingDelete && <Notice tone="danger">{actionError}</Notice>}
      {refreshError && (
        <Notice tone="warning" action={{ label: t("common.retry"), onClick: () => void refresh() }}>
          {t("alertRulesPage.error.refresh")}
          {refreshError !== t("alertRulesPage.error.refresh") && <div>{refreshError}</div>}
        </Notice>
      )}

      <TestResultPanel testResult={testResult} />

      {formOpen && (
        <div ref={panelRef} className="scroll-mt-24">
          <Card title={editingRule ? `${t("alertRulesPage.editForm.title")}: ${editingRule.name}` : t("alertRulesPage.createForm.title")} padding="lg">
            <CreateRuleForm
              key={editingRule?.id ?? "new"}
              servers={editingRule?.teamId ? servers.filter(server => server.teamId === editingRule.teamId) : servers}
              playbooks={editingRule?.teamId ? playbooks.filter(book => book.teamId === editingRule.teamId) : playbooks}
              initialRule={editingRule ?? undefined}
              defaultEscalationMinutes={defaultEscalationMinutes}
              canUsePlatformChannels={canUsePlatformChannels}
              onClose={() => { closeForm(); void refresh(); }}
            />
          </Card>
        </div>
      )}

      <AlertIncidentsSection
        key={`${incidentStatus}:${linkedId ?? ""}`}
        closed={incidentStatus === "RESOLVED"}
        canReadServers={canReadServers}
        canReadHealth={canReadHealth}
        onStatusChange={setIncidentStatus}
        incidents={incidents}
        incidentsLoading={incidentsLoading}
        incidentsLoaded={incidentsLoaded}
        focusIncidentId={linkedId}
        busyAction={busyAction}
        loadIncidents={loadIncidents}
        ackIncident={ackIncident}
        resolveIncident={resolveIncident}
        leaveOut={leaveOut}
        hasMore={incidentsHasMore}
        loadingMore={incidentsLoadingMore}
        loadMore={loadMoreIncidents}
      />

      {onCallOnly ? null : rules.length === 0 ? (
        formOpen ? null : (
          <EmptyState
            icon={<IconSiren />}
            variant="boxed"
            title={t(platformRules.length > 0 ? "alertRulesPage.watchedByPlatform" : "alertRulesPage.empty")}
            text={platformRules.length > 0 ? t("alertRulesPage.watchedByPlatformHint", { count: platformRules.length }) : t("alertRulesPage.emptyHint")}
            action={platformRules.length > 0 ? (
              // The platform's rules are listed under all customers: the sentence above names the switch, this is it.
              <LookInAllCustomers text={null} label={t("alertRulesPage.switchToAllCustomers")} />
            ) : canManage ? (
              <ActionButton
                variant="primary"
                onClick={() => void ensureDefaults()}
                loading={busyAction === "defaults"}
              >
                {busyAction === "defaults"
                  ? t("alertRulesPage.action.processing")
                  : t("alertRulesPage.ensureDefaults")}
              </ActionButton>
            ) : undefined}
          />
        )
      ) : (
        <Section title={<span className="inline-flex items-center gap-2">{t("alertRulesPage.rules.title")}<CountBadge>{rules.length}</CountBadge></span>}>
          <label className="ui-label grid gap-1">{t("ux.findRules")}<input type="search" className={UI_INPUT} value={search} onChange={e => setFilter("q", e.target.value)} /></label>
          {!matching.length && <EmptyState title={t("ux.noMatches")} action={<ActionButton onClick={() => setFilter("q", "")}>{t("common.clear")}</ActionButton>} />}
          <PaginatedList pageSize={16} resetKey={needle} className="space-y-3">
            {matching.map((rule) => (
              <AlertRuleCard
                key={rule.id}
                rule={rule}
                servers={servers}
                canManage={canManage}
                busyAction={busyAction}
                toggleRule={toggleRule}
                testRule={testRule}
                setRulePendingDelete={setRulePendingDelete}
                onEdit={canManage ? openEdit : undefined}
                editDisabled={formOpen}
              />
            ))}
          </PaginatedList>
        </Section>
      )}
    </div>
  );
}
