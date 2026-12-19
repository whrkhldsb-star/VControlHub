"use client";

import { RowActionsMenu } from "@/components/row-actions-menu";
import { MenuItem } from "@/components/ui/menu";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { EmptyState, ListPanel } from "@/components/page-shell";
import { costMessage } from "@/lib/cost/messages";
import { isSourceManagedCost } from "@/lib/cost/types";
import { CostDeleteDialog, CostEntryFormModal } from "./cost-entry-dialogs";
import { CostBudgetPanel } from "./cost-budget-panel";
import { CostCloudBillingPanel } from "./cost-cloud-billing-panel";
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
	DailySnapshot,
	CostBudgetRecord,
} from "@/lib/cost/types";
import { ActionButton } from "@/components/action-button";
import { Pagination } from "@/components/pagination";
import { UI_TONE } from "@/lib/ui/classes";
import { Plus } from "@/components/icons";

type Props = {
	userId?: string;
	initialMonth: string;
	initialCurrency: CostCurrency;
	initialSummary: CostSummary | null;
	initialEntries: CostEntryRecord[];
	initialTotal?: number;
	selectedBudget?: string;
	initialSnapshots: DailySnapshot[];
	initialBudgets: CostBudgetRecord[];
	initialBillingAccounts: CloudBillingAccountRecord[];
	billingMock?: boolean;
	canRead: boolean;
	canManage: boolean;
	availableCurrencies: CostCurrency[];
};

export function CostPageClient({
	userId,
	initialMonth,
	initialCurrency,
	initialSummary,
	initialEntries, initialTotal, selectedBudget,
	initialSnapshots,
	initialBudgets,
	initialBillingAccounts,
	billingMock,
	canRead,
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
		initialSnapshots,
		canManage,
		t,
		locale: locale as "zh" | "en",
		addToast,
	});

	if (!canRead) {
		return <EmptyState text={t("costPage.noPermission")} variant="boxed" />;
	}

	const {
		month,
		currency,
		summary,
		entries,
		showForm,
		editingId,
		form,
		formError,
		deleteError,
		saving,
		syncingSources,
		deletingId,
		confirmDelete,
		localeTag,
		trend,
		setForm,
		setShowForm,
		setEditingId,
		setConfirmDelete,
		refreshAll,
		syncServerCosts,
		onChangeMonth,
		onChangeCurrency,
		openCreate,
		openEdit,
		submitForm,
		onConfirmDelete,
		requestDelete,
	} = state;
	const min = Math.min(0, ...trend.map(point => point.total));
	const max = Math.max(0, ...trend.map(point => point.total));
	const points = trend.map((point, i) => ({ ...point, x: i * 60 + 20, y: 75 - 70 * (point.total - min) / (max - min || 1) }));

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
								<div className={`mt-2 rounded-lg border px-2 py-1.5 text-xs ${UI_TONE.warning}`}>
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

			{trend.length > 1 ? (
				<section data-card className="p-5">
					<h2 className="ui-title-section mb-3">{t("costPage.snapshot.title")}</h2>
					{trend.every((p) => p.total === 0) ? (
						<div className="text-sm text-[var(--text-muted)]">{t("costPage.snapshot.noTrendData")}</div>
					) : (
						<svg viewBox={`0 0 ${trend.length * 60} 80`} className="h-20 w-full" aria-label={t("costPage.snapshot.title")}>
							<polyline
								fill="none"
								stroke="var(--accent)"
								strokeWidth="2"
								points={points.map(p => `${p.x},${p.y}`).join(" ")}
							/>
							{points.map((p) => (
								<circle
									key={p.date}
									cx={p.x}
									cy={p.y}
									r="2.5"
									fill="var(--accent)"
								>
									<title>{`${p.date}: ${p.total.toFixed(2)} ${t(`costPage.currency.${currency}`)}`}</title>
								</circle>
							))}
						</svg>
					)}
				</section>
			) : null}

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
								{canManage && <RowActionsMenu name={`${e.provider} · ${e.effectiveDate} · ${formatAmount(e.amount, e.currency, localeTag)}`}>
									{isSourceManagedCost(e.sourceType) && <MenuItem onSelect={() => openEdit(e, true)}>{costMessage("addAdjustment", locale)}</MenuItem>}
									<MenuItem onSelect={() => openEdit(e)}>{t("costPage.actions.edit")}</MenuItem>
									<MenuItem danger disabled={deletingId === e.id} onSelect={() => requestDelete(e)}>{t("costPage.actions.delete")}</MenuItem>
								</RowActionsMenu>}
							</div>
							{e.notes && <details><summary>{t("costPage.list.column.notes")}</summary><p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{e.notes}</p></details>}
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
										<td className="max-w-[18rem] truncate px-3 py-2 text-[var(--text-muted)]" title={e.notes ?? undefined}>{e.notes ?? "—"}</td>
										{canManage ? (
											<td className="px-3 py-2 text-right">
												<div className="flex justify-end gap-2">
													{isSourceManagedCost(e.sourceType) && (
														<ActionButton size="sm" variant="secondary" onClick={() => openEdit(e, true)}>{costMessage("addAdjustment", locale)}</ActionButton>
													)}
													<ActionButton size="sm" variant="secondary" onClick={() => openEdit(e)}>{t("costPage.actions.edit")}</ActionButton>
													<ActionButton size="sm" variant="danger" onClick={() => requestDelete(e)} disabled={deletingId === e.id}>
														{deletingId === e.id ? t("costPage.actions.deleting") : t("costPage.actions.delete")}
													</ActionButton>
												</div>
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
					onPageChange={(nextPage) => void state.fetchEntries(month, nextPage)}
				/>
			) : null}
			<CostBudgetPanel userId={userId} selectedBudget={selectedBudget} initialBudgets={initialBudgets} canManage={canManage} currencies={availableCurrencies} refreshToken={state.refreshCount} />
			<CostCloudBillingPanel
				billingMock={billingMock}
				initialAccounts={initialBillingAccounts}
				canManage={canManage}
				currencies={availableCurrencies}
				month={month}
				onImported={() => void refreshAll()}
			/>

			<CostEntryFormModal
				open={showForm && canManage}
				editingId={editingId}
				sourceDateLocked={state.sourceDateLocked}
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
