"use client";

import { useCallback, useId, useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Plus } from "@/components/icons";
import { RowActions } from "@/components/row-actions-menu";
import { Badge, FormField } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import type {
  CloudBillingAccountConfig,
  CloudBillingAccountRecord,
  CloudBillingProvider,
} from "@/lib/cost/cloud-billing/types";
import type { CostCurrency } from "@/lib/cost/types";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { useAsyncAction } from "@/lib/hooks/use-async-action";

import { inputClass } from "./cost-page-shared";
import { CostRecordPanel } from "./cost-record-panel";
import { useRecordForm } from "./use-record-form";
import { formatDateTime } from "@/lib/datetime/format";
import { describeFailure } from "@/lib/http/error-message";

const PROVIDERS: CloudBillingProvider[] = ["aws", "aliyun", "tencent", "generic_csv"];

/** An account as its form holds it. */
export type BillingFormValues = {
  name: string;
  provider: CloudBillingProvider;
  currency: CostCurrency;
  region: string;
  sampleCsv: string;
  billingCsvUrl: string;
};

const BLANK_FORM: BillingFormValues = {
  name: "",
  provider: "generic_csv",
  currency: "USD",
  region: "",
  sampleCsv: "",
  billingCsvUrl: "",
};

function formOf(account: CloudBillingAccountRecord): BillingFormValues {
  return {
    name: account.name,
    provider: account.provider,
    currency: account.currency,
    region: account.config.region ?? "",
    sampleCsv: account.config.sampleCsv ?? "",
    billingCsvUrl: account.config.billingCsvUrl ?? "",
  };
}

/** The settings the form edits, merged into what else the account keeps (its account id, its category map). */
function configOf(form: BillingFormValues, base: CloudBillingAccountConfig = {}): CloudBillingAccountConfig {
  const { region: _region, sampleCsv: _sampleCsv, billingCsvUrl: _billingCsvUrl, ...kept } = base;
  return {
    ...kept,
    ...(form.region.trim() ? { region: form.region.trim() } : {}),
    ...(form.sampleCsv.trim() ? { sampleCsv: form.sampleCsv } : {}),
    ...(form.billingCsvUrl.trim() ? { billingCsvUrl: form.billingCsvUrl.trim() } : {}),
  };
}

/**
 * The fields of an edited account that differ from the saved one: what the edit sends. The settings go as a whole
 * (the server replaces them), with what the form does not show kept; the provider is fixed once the account exists.
 */
export function changedBillingFields(saved: CloudBillingAccountRecord, next: BillingFormValues): { name?: string; currency?: CostCurrency; config?: CloudBillingAccountConfig } {
  const changes: { name?: string; currency?: CostCurrency; config?: CloudBillingAccountConfig } = {};
  if (next.name.trim() !== saved.name) changes.name = next.name.trim();
  if (next.currency !== saved.currency) changes.currency = next.currency;
  const was = formOf(saved);
  if (next.region.trim() !== was.region.trim() || next.billingCsvUrl.trim() !== was.billingCsvUrl.trim() || next.sampleCsv.trim() !== was.sampleCsv.trim()) {
    changes.config = configOf(next, saved.config);
  }
  return changes;
}

type Props = {
  initialAccounts: CloudBillingAccountRecord[];
  canManage: boolean;
  currencies: CostCurrency[];
  month: string;
  onImported?: () => void;
};

function useBillingAccounts({ initialAccounts, canManage, month, onImported }: Props) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [accounts, setAccounts] = useState(initialAccounts);
  const [nextPage, setNextPage] = useState(initialAccounts.length === 200 ? 2 : null);
  const more = useAsyncAction();
  const revision = useRef(0);
  const loadMore = () => more.run("accounts", async () => {
    const version = revision.current;
    if (!nextPage) return;
    const data = await api.get<{ accounts: CloudBillingAccountRecord[] }>(`/api/cost/billing-accounts?page=${nextPage}`);
    if (version !== revision.current) return;
    const seen = new Set(accounts.map(row => row.id));
    setAccounts([...accounts, ...data.accounts.filter(row => !seen.has(row.id))]);
    setNextPage(data.accounts.length === 200 ? nextPage + 1 : null);
  }, { fallback: t("costPage.billing.reloadFailed"), onError: message => addToast("error", message) });
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const toggling = useAsyncAction();
  const togglingId = toggling.busyKey;
  const [pendingDelete, setPendingDelete] = useState<CloudBillingAccountRecord | null>(null);
  const saving = useAsyncAction();
  const submitting = saving.busyKey !== null;
  const fieldId = useId();
  const [form, setForm] = useState<BillingFormValues>(BLANK_FORM);
  // The account whose changes the form holds; null while it adds a new one. An account could not be changed once
  // added: a new CSV address meant deleting it, with its import settings, and adding it again.
  const [editing, setEditing] = useState<CloudBillingAccountRecord | null>(null);

  const reload = useCallback(async () => {
    const version = ++revision.current;
    try {
      const data = await api.get<{ accounts: CloudBillingAccountRecord[] }>("/api/cost/billing-accounts");
      if (version !== revision.current) return;
      revision.current++;
      setNextPage(data.accounts.length === 200 ? 2 : null);
      setAccounts(data.accounts);
    } catch {
      addToast("warning", t("costPage.billing.reloadFailed"));
    }
  }, [addToast, t]);

  // An account typed on while the last one was saving keeps the form open.
  const recordForm = useRecordForm({
    canManage,
    editingId: editing?.id ?? null,
    dirty: editing ? Object.keys(changedBillingFields(editing, form)).length > 0
      : Boolean(form.name || form.sampleCsv || form.billingCsvUrl || form.region || form.provider !== BLANK_FORM.provider || form.currency !== BLANK_FORM.currency),
    onReset: () => {
      setEditing(null);
      setForm(BLANK_FORM);
    },
  });
  const { setError: setFormError, close: closeEdit } = recordForm;
  const update = (change: Partial<BillingFormValues>) => {
    setFormError(null);
    setForm((current) => ({ ...current, ...change }));
  };

  const startEdit = (account: CloudBillingAccountRecord) => {
    recordForm.revealEdit();
    setEditing(account);
    setForm(formOf(account));
  };

  const submit = async () => {
    setFormError(null);
    if (!form.name.trim()) {
      setFormError(t("costPage.billing.error.nameRequired"));
      return;
    }
    const generic = form.provider === "generic_csv";
    const changes = editing ? changedBillingFields(editing, form) : null;
    const needsSource = generic || !editing || (editing.enabled && changes?.config !== undefined);
    if (needsSource && !form.sampleCsv.trim() && !form.billingCsvUrl.trim()) {
      setFormError(t(generic ? "costPage.billing.error.csvRequired" : "costPage.billing.error.providerCsvRequired"));
      return;
    }
    if (editing && changes) {
      // An edit sends what changed, and nothing when nothing did.
      if (Object.keys(changes).length === 0) {
        addToast("info", t("costPage.unchanged"));
        closeEdit();
        return;
      }
      await saving.run("save", async () => {
        await api.patch(`/api/cost/billing-accounts/${editing.id}`, changes);
        const name = form.name.trim();
        closeEdit();
        await reload();
        addToast("success", t("costPage.billing.updated", { name }));
      }, { fallback: t("costPage.billing.error"), onError: setFormError });
      return;
    }
    const submitted = form;
    await saving.run("save", async () => {
      const body: Record<string, unknown> = {
        name: form.name.trim(),
        provider: form.provider,
        currency: form.currency,
        config: configOf(form),
      };
      await api.post("/api/cost/billing-accounts", body);
      // Clear only what was sent: the fields stay editable while saving,
      // and a next account typed meanwhile is not this one.
      setForm((c) => c === submitted ? BLANK_FORM : {
        ...c,
        name: c.name === submitted.name ? "" : c.name,
        sampleCsv: c.sampleCsv === submitted.sampleCsv ? "" : c.sampleCsv,
        billingCsvUrl: c.billingCsvUrl === submitted.billingCsvUrl ? "" : c.billingCsvUrl,
      });
      recordForm.created();
      await reload();
      addToast("success", t("costPage.billing.created"));
    }, { fallback: t("costPage.billing.error"), onError: setFormError });
  };

  // The card said "disabled" and greyed out its sync, but nothing on the page switched an account on or off.
  const toggle = (account: CloudBillingAccountRecord) => toggling.run(account.id, async () => {
    await api.patch(`/api/cost/billing-accounts/${account.id}`, { enabled: !account.enabled });
    await reload();
    addToast("success", t(account.enabled ? "costPage.billing.disabledToast" : "costPage.billing.enabledToast", { name: account.name }));
  }, { fallback: t("costPage.billing.error"), onError: (message) => addToast("error", message) });

  const remove = async () => {
    if (!pendingDelete) return;
    await api.delete(`/api/cost/billing-accounts/${pendingDelete.id}`);
    if (editing?.id === pendingDelete.id) closeEdit();
    setPendingDelete(null);
    await reload();
    addToast("success", t("costPage.billing.deleted"));
  };

  const sync = async (id: string, billingMonth = month) => {
    setSyncingId(id);
    try {
      const data = await api.post<{
        result: { imported: number; skipped: number; warnings?: string[] };
      }>(`/api/cost/billing-accounts/${id}/sync`, { month: billingMonth });
      await reload();
      const summary = t("costPage.billing.syncDone", { imported: data.result.imported, skipped: data.result.skipped });
      const warnings = data.result.warnings ?? [];
      addToast(
        warnings.length > 0 ? "warning" : "success",
        warnings.length > 0 ? `${summary}${t("common.sentenceSeparator")}${warnings.join(t("common.sentenceSeparator"))}` : summary,
      );
      onImported?.();
    } catch (error) {
      addToast("error", describeFailure(t("costPage.billing.syncError"), error));
      await reload();
    } finally {
      setSyncingId(null);
    }
  };

  return {
    accounts, nextPage, more, loadMore, syncingId, sync, pendingDelete, setPendingDelete, remove, toggle, togglingId,
    editor: { recordForm, editing, submitting, submit, fieldId, form, update, startEdit },
  };
}

export function CostCloudBillingPanel(props: Props) {
  const { canManage, currencies, month } = props;
  const { t, locale } = useI18n();
  const {
    accounts, nextPage, more, loadMore, syncingId, sync, pendingDelete, setPendingDelete, remove, toggle, togglingId,
    editor: { recordForm, editing, submitting, submit, fieldId, form, update, startEdit },
  } = useBillingAccounts(props);

  return (
    <CostRecordPanel
      title={t("costPage.billing.title")}
      description={t("costPage.billing.desc")}
      dialog={<ConfirmDialog
        open={pendingDelete !== null}
        title={t("costPage.billing.deleteTitle")}
        description={t("costPage.billing.deleteConfirm", { name: pendingDelete?.name ?? "" })}
        cancelLabel={t("costPage.billing.deleteCancel")}
        confirmLabel={t("costPage.billing.deleteConfirmBtn")}
        errorFallback={t("costPage.billing.error")}
        onCancel={() => setPendingDelete(null)}
        onConfirm={remove}
      />}
      actions={canManage && !recordForm.open ? (
        <ActionButton size="sm" variant="secondary" icon={<Plus size={16} aria-hidden />} onClick={recordForm.startCreate}>
          {t("costPage.billing.create")}
        </ActionButton>
      ) : null}
      formRef={recordForm.ref}
      form={recordForm.open ? {
        title: editing ? t("costPage.billing.editTitle", { name: editing.name }) : t("costPage.billing.newTitle"),
        submitLabel: editing ? t("costPage.saveChanges") : t("costPage.billing.create"),
        submitting,
        error: recordForm.error,
        onSubmit: () => void submit(),
        onCancel: recordForm.requestDiscard,
        // A change being sent is not typed over; a new account typed meanwhile is.
        wrap: (content) => <fieldset disabled={editing !== null && submitting} className="contents">{content}</fieldset>,
        discardDialog: recordForm.discardDialog,
        children: (<>
          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
            <FormField label={t("costPage.billing.name")} htmlFor={`${fieldId}-name`}>
              <input
                id={`${fieldId}-name`}
                autoFocus={recordForm.creating}
                className={inputClass}
                maxLength={128}
                value={form.name}
                onChange={(e) => update({ name: e.target.value })}
              />
            </FormField>
            <FormField
              label={t("costPage.billing.provider")}
              htmlFor={`${fieldId}-provider`}
              hint={editing ? t("costPage.billing.providerFixed") : undefined}
            >
              <select
                id={`${fieldId}-provider`}
                className={inputClass}
                value={form.provider}
                disabled={editing !== null}
                onChange={(e) => update({ provider: e.target.value as CloudBillingProvider })}
              >
                {PROVIDERS.map((p) => (
                  <option key={p} value={p}>
                    {t(`costPage.billing.provider.${p}`)}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField label={t("costPage.billing.currency")} htmlFor={`${fieldId}-currency`}>
              <select
                id={`${fieldId}-currency`}
                className={inputClass}
                value={form.currency}
                onChange={(e) => update({ currency: e.target.value as CostCurrency })}
              >
                {currencies.map((c) => (
                  <option key={c} value={c}>
                    {t(`costPage.currency.${c}`)}
                  </option>
                ))}
              </select>
            </FormField>
            {form.provider !== "generic_csv" ? (
              <FormField label={t("costPage.billing.region")} htmlFor={`${fieldId}-region`}>
                <input
                  id={`${fieldId}-region`}
                  className={inputClass}
                  value={form.region}
                  onChange={(e) => update({ region: e.target.value })}
                />
              </FormField>
            ) : null}
          </div>
          <FormField label={t("costPage.billing.billingCsvUrl")} htmlFor={`${fieldId}-url`} hint={t("costPage.billing.billingCsvUrlHint")}>
            <input
              id={`${fieldId}-url`}
              type="url"
              inputMode="url"
              className={inputClass}
              value={form.billingCsvUrl}
              onChange={(e) => update({ billingCsvUrl: e.target.value })}
              placeholder="https://"
            />
          </FormField>
          <FormField label={t("costPage.billing.sampleCsv")} htmlFor={`${fieldId}-csv`} hint={t("costPage.billing.sampleCsvHint")}>
            <textarea
              id={`${fieldId}-csv`}
              className={`${inputClass} min-h-[88px] font-mono text-xs`}
              value={form.sampleCsv}
              onChange={(e) => update({ sampleCsv: e.target.value })}
            />
          </FormField>
        </>),
      } : null}
      empty={accounts.length === 0 ? { title: t("costPage.billing.empty"), text: t("costPage.billing.emptyHint") } : null}
      footer={nextPage && <ActionButton loading={more.busyKey !== null} onClick={() => void loadMore()}>{t("common.loadMore")}</ActionButton>}
    >
      {accounts.map((account) => (
        <article key={account.id} data-inset className="p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="ui-title-group">{account.name}</h3>
              <p className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
                {t("costPage.billing.meta", { provider: t(`costPage.billing.provider.${account.provider}`), currency: t(`costPage.currency.${account.currency}`) })}
                {account.enabled ? null : <Badge>{t("costPage.billing.disabled")}</Badge>}
              </p>
            </div>
            {canManage ? (
              <RowActions
                name={account.name}
                primary={{
                  label: syncingId === account.id ? t("costPage.billing.syncing") : t("costPage.billing.sync", { month }),
                  onSelect: () => void sync(account.id),
                  disabled: !account.enabled,
                  note: account.enabled ? undefined : t("costPage.billing.syncDisabledHint"),
                  busy: syncingId === account.id,
                }}
                items={[
                  {
                    label: t("costPage.edit"),
                    onSelect: () => recordForm.requestAction(() => startEdit(account)),
                    disabled: editing !== null || submitting,
                    note: editing !== null ? t("costPage.editBusy") : undefined,
                  },
                  {
                    label: account.enabled ? t("costPage.billing.disable") : t("costPage.billing.enable"),
                    onSelect: () => void toggle(account),
                    disabled: togglingId !== null,
                    busy: togglingId === account.id,
                  },
                  { label: t("costPage.billing.delete"), onSelect: () => setPendingDelete(account), danger: true },
                ]}
              />
            ) : null}
          </div>
          <p className="mt-2 text-xs text-[var(--text-secondary)]">
            {account.lastSyncAt
              ? t("costPage.billing.lastSync", {
                status: account.lastSyncStatus ? t(`costPage.billing.status.${account.lastSyncStatus}`) : "—",
                at: formatDateTime(account.lastSyncAt, locale),
                imported: account.lastSyncImported, skipped: account.lastSyncSkipped,
              })
              : t("costPage.billing.neverSynced")}
          </p>
          {account.lastSyncError ? (
            <p className="mt-1 text-xs text-[var(--danger)]">{account.lastSyncError}</p>
          ) : null}
        </article>
      ))}
    </CostRecordPanel>
  );
}
