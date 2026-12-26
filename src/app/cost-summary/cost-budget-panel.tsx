"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge, FormField, Notice, ProgressBar } from "@/components/ui-primitives";
import { RowActions } from "@/components/row-actions-menu";
import { Plus } from "@/components/icons";
import { NumberInput } from "@/components/ui/number-input";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useSessionGate } from "@/lib/auth/session-context";
import { useI18n } from "@/lib/i18n/use-locale";
import { toDateLocale } from "@/lib/i18n/locale-format";
import { useToast } from "@/components/toast-provider";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import type { CostBudgetRecord, CostCategory, CostCurrency } from "@/lib/cost/types";
import { CATEGORIES, formatAmount, inputClass, plainAmount } from "./cost-page-shared";
import { getErrorMessage } from "@/lib/http/error-message";
import { TONE_CLASS } from "@/lib/ui/classes";
import { persistBudgetDraft, restoreBudgetDraft, type BudgetDraft, type BudgetFormValues } from "./budget-draft";
import { CostRecordPanel } from "./cost-record-panel";
import { useRecordForm } from "./use-record-form";

export type { BudgetFormValues } from "./budget-draft";

const BLANK_FORM: BudgetFormValues = {
  name: "",
  category: "vps",
  limitAmount: "",
  currency: "CNY",
  period: "monthly",
  alertThresholdPercent: 80,
};

function formOf(budget: CostBudgetRecord): BudgetFormValues {
  return {
    name: budget.name,
    category: budget.category,
    limitAmount: budget.limitAmount,
    currency: budget.currency,
    period: budget.period,
    alertThresholdPercent: budget.alertThresholdPercent,
  };
}

/** The fields of an edited budget that differ from the saved one: what the edit sends. */
export function changedBudgetFields(saved: BudgetFormValues, next: BudgetFormValues): Partial<BudgetFormValues> {
  const changes: Partial<BudgetFormValues> = {};
  if (next.name.trim() !== saved.name) changes.name = next.name.trim();
  if (next.category !== saved.category) changes.category = next.category;
  // "100" and "100.00" are the same limit.
  if (Number(next.limitAmount.trim()) !== Number(saved.limitAmount)) changes.limitAmount = next.limitAmount.trim();
  if (next.currency !== saved.currency) changes.currency = next.currency;
  if (next.period !== saved.period) changes.period = next.period;
  if (next.alertThresholdPercent !== saved.alertThresholdPercent) changes.alertThresholdPercent = next.alertThresholdPercent;
  return changes;
}

type BudgetPanelProps = {
  userId?: string;
  initialBudgets: CostBudgetRecord[];
  canManage: boolean;
  currencies: CostCurrency[];
  /** Changes when the page reloads its cost data; budgets reload with it. */
  selectedBudget?: string;
  refreshToken?: number;
};

function useBudgetRecords({ userId, initialBudgets, canManage, selectedBudget, refreshToken = 0 }: BudgetPanelProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const teamId = useSessionGate().currentTeamId ?? null;
  const [budgets, setBudgets] = useState(initialBudgets);
  const [mountTeamId] = useState(teamId);
  const [draft, setDraft] = useState<BudgetDraft>({ form: BLANK_FORM, editing: null });
  const { form, editing } = draft;
  useEffect(() => {
    const restored = userId && canManage && restoreBudgetDraft(userId, mountTeamId);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sessionStorage is only available after hydration
    if (restored) setDraft(restored);
  }, [userId, canManage, mountTeamId]);
  const checking = useAsyncAction();
  const toggling = useAsyncAction();
  const togglingId = toggling.busyKey;
  const saving = useAsyncAction();
  const submitting = saving.busyKey !== null;
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ budget: CostBudgetRecord; teamId: string | null } | null>(null);
  const fieldId = useId();
  const changeDraft = (next: BudgetDraft) => {
    persistBudgetDraft(userId, next);
    setDraft(next);
  };
  // A draft restored after a reload, or typed on while the last one was saving, keeps the form open.
  const recordForm = useRecordForm({
    canManage,
    editingId: editing?.id ?? null,
    dirty: editing ? Object.keys(changedBudgetFields(editing, form)).length > 0 : draft.expectedTeamId !== undefined,
    onReset: () => {
      persistBudgetDraft(userId, draft, true);
      setDraft({ form: BLANK_FORM, editing: null });
    },
  });
  const { setError: setFormError, close: closeEdit } = recordForm;
  const update = (change: Partial<BudgetFormValues>) => {
    setFormError(null);
    // An open, untouched form is no draft yet: its first change starts one; null is an explicit All scope.
    changeDraft({ editing, expectedTeamId: draft.expectedTeamId === undefined ? teamId : draft.expectedTeamId, form: { ...form, ...change } });
  };

  const period = initialBudgets.find(row => row.id === selectedBudget)?.periodStart;
  useEffect(() => {
    if (selectedBudget) document.getElementById("budget-" + selectedBudget)?.focus();
  }, [selectedBudget]);
  const path = period ? `/api/cost/budgets?periodStart=${period}` : "/api/cost/budgets";
  const key = JSON.stringify([path, refreshToken]);
  const writeRefresh = useRef<string | null>(null);
  const resource = useApiResource({
    key,
    initialData: refreshToken === 0 ? { budgets: initialBudgets } : undefined,
    fetcher: (signal) => api.get<{ budgets?: CostBudgetRecord[] }>(path, { signal }),
    onSuccess: (data) => {
      if (Array.isArray(data.budgets)) setBudgets(data.budgets);
      setReloadError(null);
    },
    onError: (err) => {
      // A write reports its own failure in the form or toast. A page refresh has only this notice.
      if (writeRefresh.current !== key) setReloadError(getErrorMessage(err, t("costPage.budget.reloadFailed")));
    },
  });

  async function reload() {
    writeRefresh.current = key;
    try {
      await resource.reloadWithResult();
    } finally {
      if (writeRefresh.current === key) writeRefresh.current = null;
    }
  }

  const startEdit = (budget: CostBudgetRecord) => {
    persistBudgetDraft(userId, draft, true);
    const original = formOf(budget);
    recordForm.revealEdit();
    changeDraft({ form: original, editing: { ...original, id: budget.id }, expectedTeamId: teamId });
  };

  const submit = async () => {
    const name = form.name.trim();
    const limitAmount = plainAmount(form.limitAmount);
    setFormError(null);
    if (!name) {
      setFormError(t("costPage.budget.error.nameRequired"));
      return;
    }
    if (!limitAmount) {
      setFormError(t("costPage.budget.error.limitRequired"));
      return;
    }
    if (editing) {
      // An edit sends what changed, and nothing when nothing did.
      const changes = changedBudgetFields(editing, { ...form, limitAmount });
      if (Object.keys(changes).length === 0) {
        addToast("info", t("costPage.unchanged"));
        closeEdit();
        return;
      }
      await saving.run("save", async () => {
        await api.patch(`/api/cost/budgets/${editing.id}`, changes, { expectedTeamId: draft.expectedTeamId });
        persistBudgetDraft(userId, draft, true);
        setDraft(current => current === draft ? { form: BLANK_FORM, editing: null } : current);
        await reload();
        addToast("success", t("costPage.budget.updated", { name }));
      }, { fallback: t("costPage.error.save"), onError: setFormError });
      return;
    }
    await saving.run("save", async () => {
      await api.post("/api/cost/budgets", { ...form, name, limitAmount }, { expectedTeamId: draft.expectedTeamId });
      // Clear only what was saved: the fields stay editable while saving,
      // and a next budget typed meanwhile is not this one.
      persistBudgetDraft(userId, draft, true);
      setDraft((current) => (current === draft ? { form: BLANK_FORM, editing: null } : current));
      recordForm.created();
      await reload();
      addToast("success", t("costPage.budget.created"));
    }, { fallback: t("costPage.error.save"), onError: setFormError });
  };

  // A budget's switch decides whether it alerts; the API took it, the page had no way to set it.
  const reportFailure = (message: string) => addToast("error", message);
  const toggle = (budget: CostBudgetRecord) => toggling.run(budget.id, async () => {
    await api.patch(`/api/cost/budgets/${budget.id}`, { enabled: !budget.enabled }, { expectedTeamId: teamId });
    await reload();
    addToast("success", t(budget.enabled ? "costPage.budget.alertsOff" : "costPage.budget.alertsOn", { name: budget.name }));
  }, { fallback: t("costPage.error.save"), onError: reportFailure });

  const remove = async () => {
    if (!pendingDelete) return;
    await api.delete(`/api/cost/budgets/${pendingDelete.budget.id}`, { expectedTeamId: pendingDelete.teamId });
    if (editing?.id === pendingDelete.budget.id) closeEdit();
    setPendingDelete(null);
    await reload();
    addToast("success", t("costPage.budget.deleted"));
  };

  const check = () => checking.run("check", async () => {
    const data = await api.post<{ result: { notificationsSent: number } }>("/api/cost/budgets/check", undefined, {
      expectedTeamId: teamId,
    });
    await reload();
    addToast(
      "success",
      t("costPage.budget.checkDone", { count: data.result.notificationsSent }),
    );
  }, { fallback: t("costPage.error.load"), onError: reportFailure });

  return {
    budgets, teamId, reloadError, resource, checking, check, pendingDelete, setPendingDelete, remove, toggle, togglingId,
    editor: { recordForm, editing, submitting, submit, fieldId, form, update, startEdit },
  };
}

export function CostBudgetPanel(props: BudgetPanelProps) {
  const { canManage, currencies } = props;
  const { t, locale } = useI18n();
  // The same money format as the page's totals: "¥1,966.76", not "1966.76 CNY".
  const localeTag = toDateLocale(locale);
  const {
    budgets, teamId, reloadError, resource, checking, check, pendingDelete, setPendingDelete, remove, toggle, togglingId,
    editor: { recordForm, editing, submitting, submit, fieldId, form, update, startEdit },
  } = useBudgetRecords(props);

  return (
    <CostRecordPanel
      title={t("costPage.budget.title")}
      description={t("costPage.budget.desc")}
      dialog={<ConfirmDialog
        open={pendingDelete !== null}
        title={t("costPage.budget.deleteTitle")}
        description={t("costPage.budget.deleteConfirm", { name: pendingDelete?.budget.name ?? "" })}
        cancelLabel={t("costPage.budget.deleteCancel")}
        confirmLabel={t("costPage.budget.deleteConfirmBtn")}
        errorFallback={t("costPage.error.delete")}
        onCancel={() => setPendingDelete(null)}
        onConfirm={remove}
      />}
      actions={canManage && (
          <div className="flex flex-wrap gap-2">
            {budgets.length > 0 ? (
              <ActionButton size="sm" variant="secondary" loading={checking.busyKey !== null} onClick={check}>
                {t("costPage.budget.check")}
              </ActionButton>
            ) : null}
            {recordForm.open ? null : (
              <ActionButton size="sm" variant="secondary" icon={<Plus size={16} aria-hidden />} onClick={recordForm.startCreate}>
                {t("costPage.budget.create")}
              </ActionButton>
            )}
          </div>
      )}
      formRef={recordForm.ref}
      form={recordForm.open ? {
        title: editing ? t("costPage.budget.editTitle", { name: editing.name }) : t("costPage.budget.newTitle"),
        submitLabel: editing ? t("costPage.saveChanges") : t("costPage.budget.create"),
        submitting,
        error: recordForm.error,
        onSubmit: () => void submit(),
        onCancel: recordForm.requestDiscard,
        discardDialog: recordForm.discardDialog,
        children: (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[2fr_repeat(5,minmax(0,1fr))]">
            <FormField label={t("costPage.budget.name")} htmlFor={`${fieldId}-name`}>
              <input
                id={`${fieldId}-name`}
                autoFocus={recordForm.creating}
                className={inputClass}
                maxLength={128}
                value={form.name}
                onChange={(e) => update({ name: e.target.value })}
              />
            </FormField>
            <FormField label={t("costPage.budget.category")} htmlFor={`${fieldId}-category`}>
              <select
                id={`${fieldId}-category`}
                className={inputClass}
                value={form.category}
                onChange={(e) => update({ category: e.target.value as CostCategory })}
              >
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {t(`costPage.category.${c}`)}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField label={t("costPage.budget.limit")} htmlFor={`${fieldId}-limit`}>
              <input
                id={`${fieldId}-limit`}
                className={`${inputClass} font-mono`}
                inputMode="decimal"
                value={form.limitAmount}
                onChange={(e) => update({ limitAmount: e.target.value })}
              />
            </FormField>
            <FormField label={t("costPage.budget.currency")} htmlFor={`${fieldId}-currency`}>
              <select
                id={`${fieldId}-currency`}
                className={inputClass}
                value={form.currency}
                onChange={(e) => update({ currency: e.target.value as CostCurrency })}
              >
                {currencies.map((c) => (
                  <option key={c} value={c}>{t(`costPage.currency.${c}`)}</option>
                ))}
              </select>
            </FormField>
            <FormField label={t("costPage.budget.period")} htmlFor={`${fieldId}-period`}>
              <select
                id={`${fieldId}-period`}
                className={inputClass}
                value={form.period}
                onChange={(e) => update({ period: e.target.value })}
              >
                <option value="monthly">{t("costPage.budget.monthly")}</option>
                <option value="quarterly">{t("costPage.budget.quarterly")}</option>
                <option value="yearly">{t("costPage.budget.yearly")}</option>
              </select>
            </FormField>
            <FormField label={t("costPage.budget.alertThreshold")} htmlFor={`${fieldId}-threshold`}>
              <NumberInput
                id={`${fieldId}-threshold`}
                min={1}
                max={100}
                integer
                className="font-mono"
                value={form.alertThresholdPercent}
                onValueChange={(alertThresholdPercent) => update({ alertThresholdPercent })}
              />
            </FormField>
          </div>
        ),
      } : null}
      notice={reloadError ? (
        <Notice
          tone="warning"
          compact
          className="mt-4"
          action={{
            label: t("common.retry"),
            onClick: () => void resource.reload(),
          }}
        >
          {reloadError}
        </Notice>
      ) : null}
      empty={budgets.length === 0 ? { title: t("costPage.budget.empty"), text: t("costPage.budget.emptyHint") } : null}
    >
      {budgets.map((budget) => (
        <article key={budget.id} id={`budget-${budget.id}`} tabIndex={-1} data-inset className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="ui-title-group">{budget.name}</h3>
              <p className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
                {t("costPage.budget.scope", { category: t(`costPage.category.${budget.category}`), period: t(`costPage.budget.${budget.period}`) })}
                {budget.enabled ? null : <Badge>{t("costPage.budget.alertsOffBadge")}</Badge>}
              </p>
            </div>
            {canManage && (
              <RowActions
                name={budget.name}
                primary={{
                  label: t("costPage.edit"),
                  onSelect: () => recordForm.requestAction(() => startEdit(budget)),
                  disabled: editing !== null,
                  note: editing !== null ? t("costPage.editBusy") : undefined,
                }}
                items={[
                  {
                    label: budget.enabled ? t("costPage.budget.turnAlertsOff") : t("costPage.budget.turnAlertsOn"),
                    onSelect: () => void toggle(budget),
                    disabled: togglingId !== null,
                    busy: togglingId === budget.id,
                  },
                  { label: t("costPage.budget.delete"), onSelect: () => setPendingDelete({ budget, teamId }), danger: true },
                ]}
              />
            )}
          </div>
          <ProgressBar
            label={budget.name}
            value={budget.usagePercent}
            tone={budget.usageStatus === "exhausted" ? "danger" : budget.usageStatus === "threshold" ? "warning" : "success"}
            className="mt-3"
          />
          <p className="mt-2 flex flex-wrap items-center justify-between gap-x-3 text-xs text-[var(--text-secondary)]">
            <span className="font-mono">
              {formatAmount(budget.usageAmount, budget.currency, localeTag)} / {formatAmount(budget.limitAmount, budget.currency, localeTag)}
            </span>
            <span className="inline-flex items-center gap-1.5 font-mono">
              {`${budget.usagePercent.toFixed(1)}%`}
              {budget.usagePercent > 100 ? (
                <Badge tone="danger">{t("costPage.budget.overLimit")}</Badge>
              ) : null}
            </span>
          </p>
          {budget.otherCurrencyUsage.length > 0 ? (
            <p className={`mt-2 rounded-lg border px-2 py-1.5 text-xs ${TONE_CLASS.warning}`}>
              {t("costPage.budget.otherCurrencies", {
                // Each amount says what its number in brackets counts; "、" read as a stray mark in English.
                detail: budget.otherCurrencyUsage
                  .map((bucket) => t("costPage.summary.otherCurrencyBucket", { amount: formatAmount(bucket.totalAmount, bucket.currency, localeTag), count: bucket.entryCount }))
                  .join(t("common.listSeparator")),
              })}
            </p>
          ) : null}
        </article>
      ))}
    </CostRecordPanel>
  );
}
