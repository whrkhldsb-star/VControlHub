"use client";

import { useCallback, useMemo, useRef, useState } from "react";

import { api } from "@/lib/http/api-client";
import { isSourceManagedCost } from "@/lib/cost/types";
import { adjustmentAmountSchema, costAmountSchema } from "@/lib/cost/schema";
import { toDateLocale } from "@/lib/i18n/locale-format";
import type {
  CostCurrency,
  CostEntryRecord,
  CostSummary,
  DailySnapshot,
} from "@/lib/cost/types";

import { emptyForm, formatAmount, isValidDate } from "./cost-page-shared";
import { describeFailure } from "@/lib/http/error-message";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";
import type { ToastFn } from "@/components/toast-provider";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

export function useCostPageState(options: {
  initialMonth: string;
  initialCurrency: CostCurrency;
  initialSummary: CostSummary | null;
  initialEntries: CostEntryRecord[];
  initialTotal?: number;
  initialSnapshots: DailySnapshot[];
  canManage: boolean;
  t: TFn;
  locale: "zh" | "en";
  addToast: ToastFn;
}) {
  const {
    initialMonth,
    initialCurrency,
    initialSummary,
    initialEntries,
    initialSnapshots,
    canManage,
    t,
    locale,
    addToast,
  } = options;

  const [month, setMonth] = useState(initialMonth);
  const [currency, setCurrency] = useState<CostCurrency>(initialCurrency);
  // The filters as selected now: a refresh that runs after a slow action
  // (a sync started under another month) must load what is on screen, not
  // the month its closure captured — its newer request number made the stale
  // month win.
  const filters = useRef({ month: initialMonth, currency: initialCurrency, category: "" });
  const [category, setCategory] = useState("");
  const [summary, setSummary] = useState<CostSummary | null>(initialSummary);
  const [entries, setEntries] = useState<CostEntryRecord[]>(initialEntries);
  const [entryPage, setEntryPage] = useState(1);
  const [total, setTotal] = useState(options.initialTotal ?? initialEntries.length);
  const [snapshots, setSnapshots] = useState<DailySnapshot[]>(initialSnapshots);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adjustmentForId, setAdjustmentForId] = useState<string | null>(null);
  const editingEntry = entries.find(entry => entry.id === editingId);
  const sourceDateLocked = isSourceManagedCost(editingEntry?.sourceType ?? null);
  const [form, setFormState] = useState(emptyForm());
  // Why the entry was not saved, and why it was not deleted: each is shown in the dialog that is open, where
  // a toast would be gone before the dialog is.
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const setForm: typeof setFormState = (next) => {
    setFormError(null);
    setFormState(next);
  };
  const [saving, setSaving] = useState(false);
  const [syncingSources, setSyncingSources] = useState(false);
  // Bumped on every page refresh, so panels with their own data (budgets)
  // reload too: a new entry changes their usage.
  const [refreshCount, setRefreshCount] = useState(0);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDeleteState] = useState<{
    id: string;
    provider: string;
    amount: string;
  } | null>(null);
  const setConfirmDelete: typeof setConfirmDeleteState = (next) => {
    setDeleteError(null);
    setConfirmDeleteState(next);
  };

  const localeTag = toDateLocale(locale);
  const summaryReqSeq = useRef(0);
  const entriesReqSeq = useRef(0);
  const snapshotsReqSeq = useRef(0);

  const fetchSummary = useCallback(
    async (m: string, c: CostCurrency) => {
      const seq = ++summaryReqSeq.current;
      try {
        const data = await api.get<{ summary: CostSummary }>(`/api/cost/summary?month=${m}&currency=${c}`);
        if (seq !== summaryReqSeq.current) return;
        setSummary(data.summary);
      } catch (err) {
        if (seq !== summaryReqSeq.current) return;
        addToast("error", describeFailure(t("costPage.error.load"), err));
      }
    },
    [addToast, t],
  );

  const fetchEntries = useCallback(async (forMonth?: string, page = 1) => {
    const seq = ++entriesReqSeq.current;
    try {
      const m = forMonth ?? month;
      const qs = new URLSearchParams({ limit: "200" });
      if (page > 1) qs.set("page", String(page));
      if (m) qs.set("month", m);
      if (filters.current.category) qs.set("category", filters.current.category);
      const data = await api.get<{ entries: CostEntryRecord[]; page: number; total: number }>(`/api/cost/entries?${qs.toString()}`);
      if (seq !== entriesReqSeq.current) return;
      setEntries(data.entries);
      setEntryPage(data.page);
      setTotal(data.total);
    } catch (err) {
      if (seq !== entriesReqSeq.current) return;
      addToast("error", describeFailure(t("costPage.error.load"), err));
    }
  }, [addToast, t, month]);

  const fetchSnapshots = useCallback(async (forCurrency?: CostCurrency, forMonth?: string) => {
    const seq = ++snapshotsReqSeq.current;
    const c = forCurrency ?? currency;
    const m = forMonth ?? month;
    try {
      const qs = new URLSearchParams({ limit: "31", currency: c, month: m });
      const data = await api.get<{ snapshots: DailySnapshot[] }>(`/api/cost/snapshots?${qs.toString()}`);
      if (seq !== snapshotsReqSeq.current) return;
      setSnapshots(data.snapshots);
    } catch (err) {
      if (seq !== snapshotsReqSeq.current) return;
      // Snapshots power the trend chart only; keep the rest of the page usable
      // but surface the failure so operators are not left with a silent empty chart.
      addToast("error", describeFailure(t("costPage.error.loadSnapshots"), err));
    }
  }, [addToast, t, currency, month]);

  const refreshAll = useCallback(async () => {
    const { month: m, currency: c } = filters.current;
    setRefreshCount((count) => count + 1);
    await Promise.all([fetchSummary(m, c), fetchEntries(m), fetchSnapshots(c, m)]);
  }, [fetchSummary, fetchEntries, fetchSnapshots]);

  const syncServerCosts = useCallback(async () => {
    if (!canManage) return;
    setSyncingSources(true);
    try {
      const data = await api.post<{
        result: {
          synced: number;
          skipped: number;
          skippedDetails?: { serverName: string; reason: string }[];
        };
      }>("/api/cost/snapshots", { month });
      addToast(
        "success",
        t("costPage.actions.syncSourcesDone", { synced: data.result.synced, skipped: data.result.skipped }),
      );
      // Naming the servers that were skipped turns a false success into an
      // actionable message; the counter alone leaves the user nowhere to go.
      const details = data.result.skippedDetails ?? [];
      if (details.length > 0) {
        addToast(
          "info",
          t("costPage.actions.syncSkippedDetail", {
            detail: details
              // "web-1（…）" kept its Chinese brackets in English.
              .map((row) => t("costPage.actions.syncSkipItem", { name: row.serverName, reason: t(`costPage.actions.syncSkipReason.${row.reason}`) }))
              .join(t("common.listSeparator")),
          }),
        );
      }
      await refreshAll();
    } catch (err) {
      addToast("error", describeFailure(t("costPage.actions.syncSourcesError"), err));
    } finally {
      setSyncingSources(false);
    }
  }, [addToast, canManage, month, refreshAll, t]);

  const onChangeCategory = (value: string) => {
    filters.current.category = value;
    setCategory(value);
    setEntries([]);
    setTotal(0);
    setEntryPage(1);
    void fetchEntries(filters.current.month);
  };

  const onChangeMonth = useCallback(
    async (m: string) => {
      if (m !== filters.current.month) {
        setSummary(null);
        setEntries([]);
        setTotal(0);
        setEntryPage(1);
        setSnapshots([]);
      }
      filters.current.month = m;
      setMonth(m);
      // The trend chart must follow the selected month too, otherwise it keeps
      // rendering "last 30 days" next to a historical summary.
      const c = filters.current.currency;
      await Promise.all([fetchSummary(m, c), fetchEntries(m), fetchSnapshots(c, m)]);
    },
    [fetchSummary, fetchEntries, fetchSnapshots],
  );

  const onChangeCurrency = useCallback(
    async (c: CostCurrency) => {
      if (c !== filters.current.currency) {
        setSummary(null);
        setSnapshots([]);
      }
      filters.current.currency = c;
      setCurrency(c);
      const m = filters.current.month;
      await Promise.all([fetchSummary(m, c), fetchSnapshots(c, m)]);
    },
    [fetchSummary, fetchSnapshots],
  );

  const openCreate = () => {
    setAdjustmentForId(null);
    setEditingId(null);
    setForm(emptyForm());
    setShowForm(true);
  };

  const openEdit = (e: CostEntryRecord, adjustment = false) => {
    setEditingId(adjustment ? null : e.id);
    setAdjustmentForId(adjustment ? e.id : null);
    setForm({
      category: e.category,
      provider: e.provider,
      amount: adjustment ? "" : e.amount,
      currency: e.currency,
      effectiveDate: e.effectiveDate,
      notes: adjustment ? "" : e.notes ?? "",
    });
    setShowForm(true);
  };

  const submitForm = async () => {
    if (!canManage) return;
    setFormError(null);
    if (!form.provider.trim() || !form.amount.trim() || !isValidDate(form.effectiveDate)) {
      setFormError(t("costPage.form.error.required"));
      return;
    }
    const signed = adjustmentForId || editingEntry?.tags.some(tag => tag.startsWith("adjustment-for:"));
    const amountCheck = (signed ? adjustmentAmountSchema : costAmountSchema).safeParse(form.amount.trim());
    if (!amountCheck.success) {
      setFormError(firstSchemaSentence(amountCheck.error) ?? t("costPage.form.error.required"));
      return;
    }
    setSaving(true);
    try {
      const payload = {
        category: form.category,
        provider: form.provider.trim(),
        amount: form.amount.trim(),
        currency: form.currency,
        ...(sourceDateLocked ? {} : { effectiveDate: form.effectiveDate }),
        ...(adjustmentForId ? { adjustmentForId } : {}),
        notes: form.notes.trim() || null,
      };
      if (editingId) {
        await api.patch(`/api/cost/entries/${editingId}`, payload);
      } else {
        await api.post("/api/cost/entries", payload);
      }
      setShowForm(false);
      setEditingId(null);
      addToast("success", t("costPage.toast.saved"));
      await refreshAll();
    } catch (err) {
      setFormError(describeFailure(t("costPage.error.save"), err));
    } finally {
      setSaving(false);
    }
  };

  const onConfirmDelete = async () => {
    if (!confirmDelete) return;
    setDeletingId(confirmDelete.id);
    try {
      await api.delete(`/api/cost/entries/${confirmDelete.id}`);
      setConfirmDelete(null);
      addToast("success", t("costPage.toast.deleted"));
      await refreshAll();
    } catch (err) {
      setDeleteError(describeFailure(t("costPage.error.delete"), err));
    } finally {
      setDeletingId(null);
    }
  };

  const requestDelete = (e: CostEntryRecord) => {
    setConfirmDelete({
      id: e.id,
      provider: e.provider,
      amount: formatAmount(e.amount, e.currency, localeTag),
    });
  };

  const trend = useMemo(() => {
    return [...snapshots]
      .sort((a, b) => a.snapshotDate.localeCompare(b.snapshotDate))
      .slice(-14)
      .map((s) => ({
        date: s.snapshotDate.slice(5),
        total: Number(s.totalAmount),
      }));
  }, [snapshots]);

  return {
    month,
    currency,
    summary,
    entries,
    entryPage, total, fetchEntries, category, onChangeCategory,
    showForm,
    editingId,
    sourceDateLocked,
    adjustmentForId,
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
    refreshCount,
    syncServerCosts,
    onChangeMonth,
    onChangeCurrency,
    openCreate,
    openEdit,
    submitForm,
    onConfirmDelete,
    requestDelete,
  };
}
