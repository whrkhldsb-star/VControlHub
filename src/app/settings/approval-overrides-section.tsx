"use client";

import { useId, useMemo } from "react";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AlertTriangle, Pencil, Plus, RefreshCw, Trash2 } from "@/components/icons";
import { Badge, Notice } from "@/components/ui-primitives";
import type { OverrideField } from "@/lib/command/approval-policy";
import type { ApprovalPolicyMode, MaxAiAutomationMode } from "@/lib/settings/command-policy";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import {
  APPROVAL_FIELDS,
  MAX_MODE_RANK,
  POLICY_MODES,
  STRICTNESS,
  approvalLabels,
  concretePlatformValue,
  draftRelaxes,
  type ApprovalOverrideRow,
  type Scope,
} from "./approval-override-draft";
import { ApprovalOverridePreview, type PolicyPreviewServer } from "./approval-override-preview";
import { useApprovalOverrides } from "./use-approval-overrides";

export {
  concretePlatformValue,
  draftChanged,
  draftRelaxes,
  type ApprovalOverrideRow,
  type ApprovalOverridesList,
} from "./approval-override-draft";
export { matchPreviewServers, type PolicyPreviewServer } from "./approval-override-preview";

/**
 * The AI ceilings an override offers: the three tiers of the assistant (Manual, Auto, Full auto). A legacy `plan`
 * ceiling stays valid; it is listed only while a rule already holds it, as the read-only form of Manual.
 */
const MAX_MODES: MaxAiAutomationMode[] = ["confirm", "auto", "full_auto"];

/**
 * Layered approval & AI policy overrides, for platform administrators only.
 *
 * A rule targets a customer (`team:<id>`), a server policy tag (`tag:<t>`) or both (`team:<id>|tag:<t>`) and
 * sets any of the five policy fields; a field left empty inherits the platform default. Precedence per server:
 * customer + tag > tag > customer > platform, strictest-wins across the servers of one request. The page marks
 * every field a rule RELAXES below the platform default; the AI ceiling fields can only tighten (an AI ceiling
 * above the platform's has no effect, and critical actions in full auto can never be re-allowed), and a tag
 * rule never relaxes deployment approval. Saving an edit sends the version it started from: a rule changed
 * meanwhile is refused (409). The edit stays in the form, beside the values saved since, until the administrator
 * keeps it (the next save overwrites) or takes the latest values: the draft used to be thrown away.
 *
 * "Preview effective policy" asks the server which rules apply to chosen servers and what results; servers are
 * picked by name, customer or tag (the preview used to ask for raw server ids).
 */
export function ApprovalOverridesSection({ serverOptions = [], savedSettings }: {
  serverOptions?: PolicyPreviewServer[];
  savedSettings?: Record<string, string>;
} = {}) {
  const { t } = useI18n();
  const formId = useId();
  const overrides = useApprovalOverrides(savedSettings);
  const { load, data, platform, draft, setDraft, conflictLatest } = overrides;
  const { optionLabel, ceilingLabel } = approvalLabels(t);
  const customersById = useMemo(() => new Map((data?.customers ?? []).map((customer) => [customer.id, customer])), [data]);
  const inheritLabel = t("settingsPage.approvalOverrides.inherit");

  const scopeLabel = (row: Pick<ApprovalOverrideRow, "teamId" | "teamName" | "serverTag">) => {
    const customer = row.teamId ? row.teamName ?? customersById.get(row.teamId)?.name ?? row.teamId : null;
    if (customer && row.serverTag) return t("settingsPage.approvalOverrides.scope.customerTagValue", { customer, tag: row.serverTag });
    if (customer) return t("settingsPage.approvalOverrides.scope.customerValue", { customer });
    return t("settingsPage.approvalOverrides.scope.tagValue", { tag: row.serverTag ?? "" });
  };

  // The preview names a matched rule as this list does, by its name and whom it applies to, never by its scope key.
  // It resolves against the same saved revision as the list; a rule missing here has changed since (null).
  const ruleLabel = (ruleId: string) => {
    const row = data?.overrides.find((override) => override.id === ruleId);
    if (!row) return null;
    const scope = scopeLabel(row);
    return row.description ? t("settingsPage.approvalOverrides.preview.ruleName", { name: row.description, scope }) : scope;
  };

  const fieldValue = (value: string | false | null, field: OverrideField) => {
    if (value === null) return inheritLabel;
    if (field === "aiFullAutoAllowCritical") return t("settingsPage.approvalOverrides.neverAllowCritical");
    if (field === "aiMaxAutomationMode") return ceilingLabel(String(value));
    return optionLabel(String(value));
  };

  const relaxed = draft && platform ? draftRelaxes(draft, platform) : [];
  const ceilingLocked = Boolean(data && !data.canManageAiCeilings);

  return (
    <section
      id="approval-overrides"
      aria-labelledby={`${formId}-title`}
      data-tile
      className="scroll-mt-24 space-y-4 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={`${formId}-title`} className="ui-title-group">{t("settingsPage.approvalOverrides.title")}</h2>
          <p className="mt-1 text-[13px] leading-5 text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.description")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <ActionButton size="sm" variant="ghost" icon={<RefreshCw size={14} aria-hidden />} onClick={overrides.reload} disabled={load.status === "loading"}>
            {t("settingsPage.approvalOverrides.reload")}
          </ActionButton>
          <ActionButton size="sm" variant="secondary" icon={<Plus size={14} aria-hidden />} onClick={overrides.startCreate} disabled={!data || Boolean(draft)}>
            {t("settingsPage.approvalOverrides.add")}
          </ActionButton>
        </div>
      </div>

      {overrides.conflict ? (
        <Notice tone="warning" title={t("settingsPage.approvalOverrides.conflictTitle")} onDismiss={() => overrides.setConflict(false)} dismissLabel={t("common.close")}>
          {t("settingsPage.approvalOverrides.conflictBody")}
        </Notice>
      ) : null}
      {load.status === "error" ? <Notice tone="danger">{load.message}</Notice> : null}
      {load.status === "loading" ? <p className="text-sm text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.loading")}</p> : null}

      {platform ? (
        <p data-platform-defaults="" className="text-xs text-[var(--text-secondary)]">
          {t("settingsPage.approvalOverrides.platformDefaults", {
            command: optionLabel(concretePlatformValue(platform, "commandApprovalPolicy")),
            ai: optionLabel(concretePlatformValue(platform, "aiCommandApprovalPolicy")),
            deploy: optionLabel(concretePlatformValue(platform, "deployApprovalPolicy")),
            ceiling: ceilingLabel(platform.aiMaxAutomationMode),
            critical: optionLabel(String(platform.aiFullAutoAllowCritical)),
          })}
        </p>
      ) : null}

      {draft && data && platform ? (
        <form
          aria-label={t(draft.id ? "settingsPage.approvalOverrides.editAria" : "settingsPage.approvalOverrides.createAria")}
          className="space-y-3 rounded-lg border border-[var(--border)] p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void overrides.save();
          }}
        >
          {overrides.conflictRuleId ? (
            <Notice tone="warning" title={t("settingsPage.approvalOverrides.conflictDraftTitle")} data-testid="approval-override-conflict">
              {conflictLatest ? (
                <>
                  <p>{t("settingsPage.approvalOverrides.conflictDraftBody")}</p>
                  <p className="mt-2 font-medium text-[var(--text-primary)]">{t("settingsPage.approvalOverrides.conflictLatest")}{t("common.colon")}{scopeLabel(conflictLatest)}</p>
                  <dl className="mt-1 grid gap-x-4 gap-y-1 sm:grid-cols-2" data-conflict-latest={conflictLatest.id}>
                    {(["commandApprovalPolicy", "aiCommandApprovalPolicy", "deployApprovalPolicy", "aiMaxAutomationMode", "aiFullAutoAllowCritical"] as const).map((field) => (
                      <div key={field} data-field={field} className="flex flex-wrap gap-1">
                        <dt className="text-[var(--text-muted)]">{t(`settingsPage.approvalOverrides.field.${field}`)}{t("common.colon")}</dt>
                        <dd className="text-[var(--text-primary)]">{fieldValue(conflictLatest[field], field)}</dd>
                      </div>
                    ))}
                  </dl>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <ActionButton size="xs" variant="secondary" onClick={overrides.keepDraft}>
                      {t("settingsPage.approvalOverrides.conflictKeepMine")}
                    </ActionButton>
                    <ActionButton size="xs" variant="ghost" onClick={() => overrides.startEdit(conflictLatest)}>
                      {t("settingsPage.approvalOverrides.conflictUseLatest")}
                    </ActionButton>
                  </div>
                </>
              ) : (
                <>
                  <p>{t("settingsPage.approvalOverrides.conflictDeleted")}</p>
                  <ActionButton size="xs" variant="secondary" className="mt-2" onClick={overrides.keepDraft}>
                    {t("settingsPage.approvalOverrides.conflictSaveAsNew")}
                  </ActionButton>
                </>
              )}
            </Notice>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.scope.label")}</span>
              <select
                className={UI_INPUT}
                value={draft.scope}
                disabled={Boolean(draft.id)}
                onChange={(event) => {
                  const nextScope = event.target.value as Scope;
                  const platformDeploy = concretePlatformValue(platform, "deployApprovalPolicy");
                  const resetDeploy =
                    nextScope === "tag" &&
                    draft.deployApprovalPolicy !== "" &&
                    STRICTNESS[draft.deployApprovalPolicy] < STRICTNESS[platformDeploy];
                  setDraft({
                    ...draft,
                    scope: nextScope,
                    ...(resetDeploy ? { deployApprovalPolicy: "" } : {}),
                  });
                }}
              >
                <option value="customer">{t("settingsPage.approvalOverrides.scope.customer")}</option>
                <option value="tag">{t("settingsPage.approvalOverrides.scope.tag")}</option>
                <option value="customer_tag">{t("settingsPage.approvalOverrides.scope.customerTag")}</option>
              </select>
            </label>
            {draft.scope !== "tag" ? (
              <label className="space-y-1 text-xs">
                <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.customer")}</span>
                <select
                  className={UI_INPUT}
                  value={draft.teamId}
                  onChange={(event) => setDraft({ ...draft, teamId: event.target.value })}
                >
                  <option value="">{t("settingsPage.approvalOverrides.customerPlaceholder")}</option>
                  {data.customers.filter((customer) => !customer.deleted || customer.id === draft.teamId).map((customer) => (
                    <option key={customer.id} value={customer.id}>{customer.name}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {draft.scope !== "customer" ? (
              <label className="space-y-1 text-xs">
                <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.tag")}</span>
                <input
                  className={cn(UI_INPUT, "font-mono")}
                  value={draft.serverTag}
                  list={`${formId}-tags`}
                  maxLength={64}
                  placeholder="prod"
                  onChange={(event) => setDraft({ ...draft, serverTag: event.target.value })}
                />
                <datalist id={`${formId}-tags`}>
                  {data.knownPolicyTags.map((tag) => <option key={tag} value={tag} />)}
                </datalist>
              </label>
            ) : null}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {APPROVAL_FIELDS.map(({ field, labelKey }) => {
              const platformValue = concretePlatformValue(platform, field);
              // A tag rule may not relax deployment approval below the platform's.
              const lockRelax = field === "deployApprovalPolicy" && draft.scope === "tag";
              return (
                <label key={field} className="space-y-1 text-xs">
                  <span className="flex flex-wrap items-center gap-1.5 text-[var(--text-muted)]">
                    {t(labelKey)}
                    {relaxed.includes(field) ? <Badge tone="warning" data-relaxes={field}>{t("settingsPage.approvalOverrides.relaxesBadge")}</Badge> : null}
                  </span>
                  <select
                    className={UI_INPUT}
                    value={draft[field]}
                    onChange={(event) => setDraft({ ...draft, [field]: event.target.value as ApprovalPolicyMode | "" })}
                  >
                    <option value="">{t("settingsPage.approvalOverrides.inheritWithValue", { value: optionLabel(platformValue) })}</option>
                    {POLICY_MODES.map((mode) => (
                      <option key={mode} value={mode} disabled={lockRelax && STRICTNESS[mode] < STRICTNESS[platformValue]}>
                        {optionLabel(mode)}
                      </option>
                    ))}
                  </select>
                  {lockRelax ? <span className="block text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.tagNoDeployRelax")}</span> : null}
                </label>
              );
            })}
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsClient.field.ai.maxAutomationMode.label")}</span>
              <select
                className={UI_INPUT}
                value={draft.aiMaxAutomationMode}
                disabled={ceilingLocked}
                onChange={(event) => setDraft({ ...draft, aiMaxAutomationMode: event.target.value as MaxAiAutomationMode | "" })}
              >
                <option value="">{t("settingsPage.approvalOverrides.inheritWithValue", { value: ceilingLabel(platform.aiMaxAutomationMode) })}</option>
                {/* A legacy plan ceiling stays selectable while the rule holds it; new rules pick one of three tiers. */}
                {(draft.aiMaxAutomationMode === "plan" ? (["plan", ...MAX_MODES] as MaxAiAutomationMode[]) : MAX_MODES).map((mode) => (
                  // Tighten-only: a ceiling above the platform's would have no effect.
                  <option key={mode} value={mode} disabled={MAX_MODE_RANK[mode] > MAX_MODE_RANK[platform.aiMaxAutomationMode]}>
                    {ceilingLabel(mode)}
                  </option>
                ))}
              </select>
              <span className="block text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.tightenOnly")}</span>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsClient.field.ai.fullAutoAllowCritical.label")}</span>
              <select
                className={UI_INPUT}
                value={draft.aiFullAutoAllowCritical}
                disabled={ceilingLocked}
                onChange={(event) => setDraft({ ...draft, aiFullAutoAllowCritical: event.target.value as "" | "false" })}
              >
                <option value="">{t("settingsPage.approvalOverrides.inheritWithValue", { value: optionLabel(String(platform.aiFullAutoAllowCritical)) })}</option>
                <option value="false">{t("settingsPage.approvalOverrides.neverAllowCritical")}</option>
              </select>
              <span className="block text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.criticalNeverRelaxed")}</span>
            </label>
          </div>
          {ceilingLocked ? <p className="text-[11px] text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.ceilingLocked")}</p> : null}

          <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <label className="space-y-1 text-xs">
              <span className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.descriptionLabel")}</span>
              <input
                className={UI_INPUT}
                value={draft.description}
                maxLength={200}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
              />
              {t("settingsPage.approvalOverrides.enabled")}
            </label>
          </div>

          {relaxed.length > 0 ? (
            <Notice tone="warning" title={t("settingsPage.approvalOverrides.relaxTitle")}>
              {t("settingsPage.approvalOverrides.relaxBody", { fields: relaxed.map((field) => t(`settingsPage.approvalOverrides.field.${field}`)).join(t("common.listSeparator")) })}
            </Notice>
          ) : null}
          {overrides.formError ? <Notice tone="danger">{overrides.formError}</Notice> : null}

          <div className="flex flex-wrap justify-end gap-2">
            <ActionButton size="sm" variant="ghost" onClick={overrides.requestCancel} disabled={overrides.saving}>
              {t("common.cancel")}
            </ActionButton>
            <ActionButton size="sm" variant="primary" type="submit" loading={overrides.saving} disabled={Boolean(overrides.conflictRuleId)}>
              {t(draft.id ? "settingsPage.approvalOverrides.saveEdit" : "settingsPage.approvalOverrides.saveNew")}
            </ActionButton>
          </div>
        </form>
      ) : null}
      <ConfirmDialog
        open={overrides.confirmDiscard}
        title={t("settingsPage.approvalOverrides.discardTitle")}
        description={t("settingsPage.approvalOverrides.discardBody")}
        cancelLabel={t("settingsPage.approvalOverrides.keepEditing")}
        confirmLabel={t("settingsPage.approvalOverrides.discardConfirm")}
        onCancel={() => overrides.setConfirmDiscard(false)}
        onConfirm={overrides.closeDraft}
      />

      {data ? (
        data.overrides.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.empty")}</p>
        ) : (
          <ul className="space-y-2" aria-label={t("settingsPage.approvalOverrides.listAria")}>
            {data.overrides.map((row) => (
              <li key={row.id} data-override={row.scopeKey} className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-[var(--text-primary)]">{scopeLabel(row)}</span>
                  {!row.enabled ? <Badge tone="neutral">{t("settingsPage.approvalOverrides.disabled")}</Badge> : null}
                  {row.teamDeleted ? <Badge tone="warning">{t("settingsPage.approvalOverrides.customerDeleted")}</Badge> : null}
                  {row.relaxes.length > 0 ? (
                    <Badge tone="warning">
                      <AlertTriangle size={11} aria-hidden />
                      {t("settingsPage.approvalOverrides.relaxesCount", { count: row.relaxes.length })}
                    </Badge>
                  ) : null}
                  <span className="ml-auto flex flex-wrap gap-2">
                    <ActionButton size="xs" variant="ghost" icon={<Pencil size={12} aria-hidden />} onClick={() => overrides.startEdit(row)} disabled={Boolean(draft)}>
                      {t("settingsPage.approvalOverrides.edit")}
                    </ActionButton>
                    {overrides.confirmDeleteId === row.id ? (
                      <>
                        <ActionButton size="xs" variant="danger-solid" loading={overrides.deletingId === row.id} onClick={() => void overrides.remove(row)}>
                          {t("settingsPage.approvalOverrides.confirmDelete")}
                        </ActionButton>
                        <ActionButton size="xs" variant="ghost" onClick={() => overrides.setConfirmDeleteId(null)}>
                          {t("common.cancel")}
                        </ActionButton>
                      </>
                    ) : (
                      <ActionButton size="xs" variant="danger" icon={<Trash2 size={12} aria-hidden />} onClick={() => overrides.setConfirmDeleteId(row.id)}>
                        {t("settingsPage.approvalOverrides.delete")}
                      </ActionButton>
                    )}
                  </span>
                </div>
                {row.description ? <p className="mt-1 text-[var(--text-secondary)]">{row.description}</p> : null}
                <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2">
                  {(["commandApprovalPolicy", "aiCommandApprovalPolicy", "deployApprovalPolicy", "aiMaxAutomationMode", "aiFullAutoAllowCritical"] as const).map((field) => (
                    <div key={field} data-field={field} className="flex flex-wrap gap-1">
                      <dt className="text-[var(--text-muted)]">{t(`settingsPage.approvalOverrides.field.${field}`)}{t("common.colon")}</dt>
                      <dd className={cn(row[field] === null ? "text-[var(--text-muted)]" : "text-[var(--text-primary)]", row.relaxes.includes(field) && "text-[var(--warning)]")}>
                        {fieldValue(row[field], field)}
                      </dd>
                    </div>
                  ))}
                </dl>
              </li>
            ))}
          </ul>
        )
      ) : null}

      <ApprovalOverridePreview formId={formId} serverOptions={serverOptions} ruleLabel={ruleLabel}
        policyRevision={data ? JSON.stringify([data.platform, data.overrides.map(({ id, version }) => [id, version])]) : null} />
    </section>
  );
}
