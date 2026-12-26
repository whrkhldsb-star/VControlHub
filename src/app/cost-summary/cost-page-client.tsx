"use client";

import { RowActions } from "@/components/row-actions-menu";
import { Disclosure } from "@/components/ui/disclosure";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { EmptyState, ListPanel } from "@/components/page-shell";
import { costMessage } from "@/lib/cost/messages";
import { isSourceManagedCost } from "@/lib/cost/types";
import { CostDeleteDialog, CostEntryFormModal } from "./cost-entry-dialogs";
import { CostBudgetPanel } from "./cost-budget-panel";
import { CostCloudBillingPanel } from "./cost-cloud-billing-panel";
import { CostMonthChart } from "./cost-month-chart";
import {
  CATEGORIES,
  formatAmount,
  inputClass,
  labelClass,
} from "./cost-page-shared";
import { useCostPageState } from "./use-cost-page-state";

import type { CloudBillingAccountRecord } from "@/lib/cost/cloud-billing/types";
import type {
  CostCurrency,
  CostEntryRecord,
  CostSummary,
  CostBudgetRecord,
} from "@/lib/cost/types";
import { ActionButton } from "@/components/action-button";
import { Pagination } from "@/components/pagination";
import { TONE_CLASS } from "@/lib/ui/classes";
import { Plus } from "@/components/icons";

type Props = {
  userId?: string;
  initialMonth: string;
  initialCurrency: CostCurrency;
  initialSummary: CostSummary | null;
  initialEntries: CostEntryRecord[];
  initialTotal?: number;
  selectedBudget?: string;
  initialBudgets: CostBudgetRecord[];
  initialBillingAccounts: CloudBillingAccountRecord[];
  canManage: boolean;
  availableCurrencies: CostCurrency[];
};

/** A note of a line or two stands under its entry; a longer one is folded. */
function EntryNote({ text, title }: { text: string; title: string }) {
  const note = <p className="whitespace-pre-wrap text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{text}</p>;
  return text.length <= 60 && !text.includes("\n") ? note : <Disclosure variant="inset" title={title}>{note}</Disclosure>;
}

function CostEntryList({ state, canManage }: {
  state: ReturnType<typeof useCostPageState>;
  canManage: boolean;
}) {
  const { t, locale } = useI18n();
  const {
    entries, localeTag, deletingId, syncingSources, refreshAll, syncServerCosts, openCreate, openEdit, requestDelete,
  } = state;
  /** What a billing source writes is corrected with an entry beside it. */
  const change = (entry: CostEntryRecord) => isSourceManagedCost(entry.sourceType)
    ? { label: costMessage("addAdjustment", locale), onSelect: () => openEdit(entry, true) }
    : { label: t("costPage.actions.edit"), onSelect: () => openEdit(entry) };
  const entryName = (entry: CostEntryRecord) => `${entry.provider} · ${entry.effectiveDate} · ${formatAmount(entry.amount, entry.currency, localeTag)}`;

  return (
    <>
      <ListPanel
        title={t("costPage.list.title")}
        count={state.total}
        actions={
          <div className="flex flex-wrap gap-2">
            <select className={`${inputClass} w-32`} aria-label={t("costPage.list.column.category")}
              value={state.category} onChange={event => state.onChangeCategory(event.target.value)}>
              <option value="">{t("costPage.list.allCategories")}</option>
              {CATEGORIES.map(category => <option key={category} value={category}>{t(`costPage.category.${category}`)}</option>)}
            </select>
            <ActionButton variant="secondary" onClick={() => void refreshAll()}>{t("costPage.actions.refresh")}</ActionButton>
            {canManage ? (
              <ActionButton variant="secondary" onClick={() => void syncServerCosts()} disabled={syncingSources}>
                {syncingSources ? t("costPage.actions.syncingSources") : t("costPage.actions.syncSources")}
              </ActionButton>
            ) : null}
            {canManage ? (
              <ActionButton icon={<Plus size={16} aria-hidden />} variant="primary" onClick={openCreate}>{t("costPage.actions.newEntry")}</ActionButton>
            ) : null}
          </div>
        }
        empty={
        entries.length === 0 ? (
          <EmptyState title={t("costPage.list.emptyTitle")}>
            <p>{t("costPage.list.emptySteps")}</p>
            <p className="mt-1">{t("costPage.list.emptyHint")}</p>
          </EmptyState>
        ) : undefined
      }
        bodyClassName={entries.length === 0 ? undefined : "p-0"}
      >
        {entries.length > 0 ? (
          <><ul className="divide-y divide-[var(--border)] md:hidden">
            {entries.map(e => <li key={e.id} className="min-w-0 space-y-1 p-3 text-sm">
              <div className="flex items-start justify-between gap-2"><div className="min-w-0">
                <strong>{formatAmount(e.amount, e.currency, localeTag)}</strong> <time>{e.effectiveDate}</time>
                <p className="break-words">{e.provider} · {t(`costPage.category.${e.category}`)}</p></div>
                {canManage ? (
                  <RowActions name={entryName(e)} items={[
                    change(e),
                    { label: t("costPage.actions.delete"), onSelect: () => requestDelete(e), busy: deletingId === e.id, danger: true },
                  ]} />
                ) : null}
              </div>
              {e.notes ? <EntryNote text={e.notes} title={t("costPage.list.column.notes")} /> : null}
            </li>)}
          </ul><div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[40rem] text-sm text-[var(--text-primary)]">
              <thead>
                <tr className="border-b border-[var(--border)] bg-[var(--surface-elevated)] text-left text-xs text-[var(--text-muted)]">
                  <th className="px-3 py-2">{t("costPage.list.column.date")}</th>
                  <th className="px-3 py-2">{t("costPage.list.column.category")}</th>
                  <th className="px-3 py-2">{t("costPage.list.column.provider")}</th>
                  <th className="px-3 py-2 text-right">{t("costPage.list.column.amount")}</th>
                  <th className="px-3 py-2">{t("costPage.list.column.notes")}</th>
                  {canManage ? <th className="px-3 py-2 text-right">{t("costPage.list.column.actions")}</th> : null}
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id} className="border-b border-[var(--border)]">
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs">{e.effectiveDate}</td>
                    <td className="whitespace-nowrap px-3 py-2">{t(`costPage.category.${e.category}`)}</td>
                    <td className="px-3 py-2">{e.provider}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-mono">{formatAmount(e.amount, e.currency, localeTag)}</td>
                    {/* The note takes what the other columns leave: with a width of its own it pushed the row's actions out of a tablet's sight. */}
                    <td className="w-full min-w-[6rem] max-w-0 truncate px-3 py-2 text-[var(--text-muted)]" title={e.notes ?? undefined}>{e.notes ?? "—"}</td>
                    {canManage ? (
                      <td className="px-3 py-2">
                        <RowActions
                          name={entryName(e)}
                          className="justify-end"
                          primary={change(e)}
                          items={[
                            { label: deletingId === e.id ? t("costPage.actions.deleting") : t("costPage.actions.delete"), onSelect: () => requestDelete(e), busy: deletingId === e.id, danger: true },
                          ]}
                        />
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div></>
        ) : null}
      </ListPanel>

      {state.total > 200 ? (
        <Pagination
          page={state.entryPage}
          pageSize={200}
          totalItems={state.total}
          onPageChange={(nextPage) => void state.fetchEntries(state.month, nextPage)}
        />
      ) : null}
    </>
  );
}

export function CostPageClient({
  userId,
  initialMonth,
  initialCurrency,
  initialSummary,
  initialEntries, initialTotal, selectedBudget,
  initialBudgets,
  initialBillingAccounts,
  canManage,
  availableCurrencies,
}: Props) {
  const { t, locale } = useI18n();
  const { addToast } = useToast();
  const state = useCostPageState({
    initialMonth,
    initialCurrency,
    initialSummary,
    initialEntries, initialTotal,
    canManage,
    t,
    locale: locale as "zh" | "en",
    addToast,
  });

  const {
    month,
    currency,
    summary,
    showForm,
    editingId,
    form,
    formError,
    deleteError,
    saving,
    deletingId,
    confirmDelete,
    localeTag,
    setForm,
    setShowForm,
    setEditingId,
    setConfirmDelete,
    refreshAll,
    onChangeMonth,
    onChangeCurrency,
    submitForm,
    onConfirmDelete,
  } = state;

  return (
    <div className="flex flex-col gap-6">
      <section data-card className="p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h2 className="ui-title-section">{t("costPage.summary.title")}</h2>
          <div className="flex flex-wrap gap-2">
            <label className={`${labelClass} flex min-w-0 flex-col gap-1.5`}>
              {t("costPage.actions.filterMonth")}
              <input
                type="month"
                value={month}
                onChange={(e) => void onChangeMonth(e.target.value)}
                className={`${inputClass} w-40`}
                aria-label={t("costPage.actions.filterMonth")}
              />
            </label>
            <label className={`${labelClass} flex min-w-0 flex-col gap-1.5`}>
              {t("costPage.summary.currency")}
              <select
                value={currency}
                onChange={(e) => void onChangeCurrency(e.target.value as CostCurrency)}
                className={`${inputClass} w-32`}
                aria-label={t("costPage.summary.currency")}
              >
                {availableCurrencies.map((c) => (
                  <option key={c} value={c}>{t(`costPage.currency.${c}`)}</option>
                ))}
              </select>
            </label>
          </div>
        </div>
        {summary ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <div>
              <div className="ui-title-caption">{t("costPage.summary.total")}</div>
              <div className="mt-1 text-3xl font-semibold text-[var(--text-primary)]">{formatAmount(summary.totalAmount, summary.currency, localeTag)}</div>
              <div className="mt-1 text-xs text-[var(--text-muted)]">
                {t("costPage.summary.range", { start: summary.rangeStart, end: summary.rangeEnd })}
              </div>
              {summary.otherCurrencies.length > 0 ? (
                <div className={`mt-2 rounded-lg border px-2 py-1.5 text-xs ${TONE_CLASS.warning}`}>
                  {t("costPage.summary.otherCurrencies", {
                    // Each amount says what its number in brackets counts; "、" read as a stray mark in English.
                    detail: summary.otherCurrencies
                      .map((bucket) => t("costPage.summary.otherCurrencyBucket", { amount: formatAmount(bucket.totalAmount, bucket.currency, localeTag), count: bucket.entryCount }))
                      .join(t("common.listSeparator")),
                  })}
                </div>
              ) : null}
            </div>
            <div>
              <div className="ui-title-caption">{t("costPage.summary.entryCount")}</div>
              <div className="mt-1 text-3xl font-semibold text-[var(--text-primary)]">{summary.entryCount}</div>
            </div>
            <div className="space-y-1">
              <div className="ui-title-caption">{t("costPage.summary.byCategory")}</div>
              {CATEGORIES.map((c) => (
                <div key={c} className="flex justify-between text-sm text-[var(--text-primary)]">
                  <span>{t(`costPage.category.${c}`)}</span>
                  <span className="font-mono">{formatAmount(summary.byCategory[c] ?? "0.00", summary.currency, localeTag)}</span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="text-sm text-[var(--text-muted)]">{t("costPage.summary.noData")}</div>
        )}
      </section>

      {summary ? (
        <CostMonthChart history={summary.history} month={summary.month} currency={summary.currency} localeTag={localeTag} onSelect={(next) => void onChangeMonth(next)} />
      ) : null}

      <CostEntryList state={state} canManage={canManage} />
      <CostBudgetPanel userId={userId} selectedBudget={selectedBudget} initialBudgets={initialBudgets} canManage={canManage} currencies={availableCurrencies} refreshToken={state.refreshCount} />
      <CostCloudBillingPanel
        initialAccounts={initialBillingAccounts}
        canManage={canManage}
        currencies={availableCurrencies}
        month={month}
        onImported={() => void refreshAll()}
      />

      <CostEntryFormModal
        open={showForm && canManage}
        editingId={editingId}
        adjustmentTitle={state.adjustmentForId ? costMessage("addAdjustment", locale) : undefined}
        form={form}
        availableCurrencies={availableCurrencies}
        saving={saving}
        error={formError}
        setForm={setForm}
        setShowForm={setShowForm}
        setEditingId={setEditingId}
        submitForm={submitForm}
        t={t}
      />
      <CostDeleteDialog
        confirmDelete={confirmDelete}
        deletingId={deletingId}
        error={deleteError}
        setConfirmDelete={setConfirmDelete}
        onConfirmDelete={onConfirmDelete}
        t={t}
      />
    </div>
  );
}
