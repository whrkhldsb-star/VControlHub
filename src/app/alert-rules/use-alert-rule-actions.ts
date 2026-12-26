"use client";

import { useCallback, useRef, useState } from "react";

import { useToast } from "@/components/toast-provider";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";

import type { AlertIncident } from "@/lib/alert/incident-dto";
import type { AlertRule, TestResult } from "./alert-rule-types";

type IncidentPage = { incidents?: AlertIncident[]; nextCursor?: string | null };

async function fetchRules(signal: AbortSignal) {
  const rules: AlertRule[] = [];
  let after: string | null = null;
  do {
    const url: string = after ? "/api/alert-rules?after=" + encodeURIComponent(after) : "/api/alert-rules";
    const page = await api.get<{ rules?: AlertRule[]; nextCursor?: string | null }>(url, { signal });
    rules.push(...(page?.rules ?? []));
    after = page?.nextCursor ?? null;
  } while (after && !signal.aborted);
  return rules;
}

export function useAlertRuleActions({
  initialRules,
  canManage,
  canViewIncidents = canManage,
  focusIncidentId = null,
}: {
  initialRules: AlertRule[];
  canManage: boolean;
  /** Alert managers, and the on-call accounts that read and acknowledge their own rules' incidents. */
  canViewIncidents?: boolean;
  focusIncidentId?: string | null;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { run, busyKey: busyAction, error: actionError, setError: setActionError } = useAsyncAction();
  // Publish the defaults response through the same resource so it supersedes any pending GET.
  const suppliedRules = useRef<AlertRule[] | null>(null);
  const { data: rules, error: refreshError, reload: refresh } = useApiResource({
    key: "alert-rules",
    initialData: initialRules,
    errorFallback: t("alertRulesPage.error.refresh"),
    fetcher: async signal => {
      const supplied = suppliedRules.current;
      suppliedRules.current = null;
      return supplied ?? fetchRules(signal);
    },
  });
  const [selectedStatus, setIncidentStatus] = useState<"ACTIVE" | "RESOLVED" | null>(null);
  const linkedId = selectedStatus ? null : focusIncidentId;
  const query = linkedId ? `focus=${encodeURIComponent(linkedId)}` : `status=${selectedStatus ?? "ACTIVE"}`;
  const { data: page, loading: incidentsLoading, reload: loadIncidents, error: listError, setData } = useApiResource<IncidentPage>({
    key: canViewIncidents ? query : null,
    fetcher: (signal) => api.get(`/api/alert-incidents?${query}`, { signal }),
    errorFallback: t("alertRulesPage.error.loadIncidents"),
  });
  const incidents = page?.incidents ?? [];
  const incidentStatus = selectedStatus ?? (incidents[0]?.status === "RESOLVED" ? "RESOLVED" : "ACTIVE");
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [incidentsLoadingMore, setIncidentsLoadingMore] = useState(false);
  const [rulePendingDelete, setPendingDelete] = useState<AlertRule | null>(null);
  /**
   * Opens the delete question for a rule, or closes it. A failure of the last attempt goes with it: it is
   * shown in that dialog, and is not news for the next rule or for a deletion that was given up.
   */
  const setRulePendingDelete = useCallback((rule: AlertRule | null) => {
    setActionError(null);
    setPendingDelete(rule);
  }, [setActionError]);

  const loadMoreIncidents = useCallback(async () => {
    if (!canViewIncidents || !page?.nextCursor || incidentsLoading || incidentsLoadingMore) return;
    setIncidentsLoadingMore(true);
    try {
      const data = await api.get<IncidentPage>(`/api/alert-incidents?status=${incidentStatus}&cursor=${encodeURIComponent(page.nextCursor)}`);
      setData(current => {
        // A refresh or a filter change supersedes an in-flight continuation.
        if (current !== page) return current;
        const previous = current.incidents ?? [];
        const seen = new Set(previous.map(incident => incident.id));
        return { ...data, incidents: [...previous, ...(data.incidents ?? []).filter(row => !seen.has(row.id))] };
      });
    } catch (error) {
      setActionError(getErrorMessage(error, t("alertRulesPage.error.loadIncidents")));
    } finally {
      setIncidentsLoadingMore(false);
    }
  }, [canViewIncidents, page, incidentsLoading, incidentsLoadingMore, incidentStatus, setData, setActionError, t]);

  function updateIncident(action: "ack" | "resolve", incidentId: string, openedAt: string) {
    const resolving = action === "resolve";
    return run(`${action}:${incidentId}`, async () => {
      await api.post("/api/alert-incidents", { incidentId, openedAt, ...(resolving ? { action } : {}) });
      addToast("success", t(resolving ? "alertRulesPage.incidents.resolvedToast" : "alertRulesPage.incidents.acked"));
      await loadIncidents();
    }, { fallback: t(resolving ? "alertRulesPage.error.resolve" : "alertRulesPage.error.ack") });
  }

  function toggleRule(id: string, enabled: boolean) {
    return run(`toggle:${id}`, async () => {
      setTestResult(null);
      await api.patch("/api/alert-rules", { id, enabled });
      await refresh();
    }, { fallback: t("alertRulesPage.error.toggle") });
  }

  function deleteRule(id: string) {
    return run(`delete:${id}`, async () => {
      setTestResult(null);
      await api.delete(`/api/alert-rules?id=${encodeURIComponent(id)}`);
      setPendingDelete(null);
      await refresh();
    }, { fallback: t("alertRulesPage.error.delete") });
  }

  function triggerNow() {
    return run("trigger", async () => {
      setTestResult(null);
      await api.put("/api/alert-rules");
      addToast("success", t("alertRulesPage.toast.triggered"));
      await Promise.all([refresh(), loadIncidents()]);
    }, { fallback: t("alertRulesPage.error.trigger") });
  }

  function ensureDefaults() {
    return run("defaults", async () => {
      setTestResult(null);
      const data = await api.patch<{ rules?: AlertRule[]; created?: number }>("/api/alert-rules", { ensureDefaults: true });
      suppliedRules.current = data.rules ?? null;
      await refresh();
      const created = Number(data.created ?? 0);
      if (!created && !data.rules?.length) {
        addToast("warning", t("alertRulesPage.toast.defaultsUnavailable"));
        return;
      }
      addToast("success", created > 0
        ? t("alertRulesPage.toast.defaultsCreated", { count: created })
        : t("alertRulesPage.toast.defaultsExists"));
    }, { fallback: t("alertRulesPage.error.defaults") });
  }

  function testRule(rule: AlertRule) {
    return run(`test:${rule.id}`, async () => {
      setTestResult(null);
      const data = await api.patch<Omit<TestResult, "ruleName">>("/api/alert-rules", { testId: rule.id });
      const deliveries = Array.isArray(data.deliveries) ? data.deliveries : [];
      const { outcome } = data;
      setTestResult({ ruleName: rule.name, deliveries, outcome });
      const message = {
        sent: "alertRulesPage.toast.testSucceeded",
        failed: "alertRulesPage.toast.testFailed",
        skipped: "alertRulesPage.toast.testSkipped",
        partial: "alertRulesPage.toast.testPartial",
      };
      addToast(outcome === "sent" ? "success" : outcome === "failed" ? "error" : "warning", t(message[outcome]));
    }, { fallback: t("alertRulesPage.error.test") });
  }

  return {
    rules: rules ?? initialRules,
    refreshError,
    incidents,
    incidentsLoading,
    incidentsLoaded: page !== null,
    incidentsHasMore: Boolean(page?.nextCursor),
    incidentStatus,
    setIncidentStatus,
    linkedId,
    incidentsLoadingMore,
    loadMoreIncidents,
    resolveIncident: (id: string, openedAt: string) => updateIncident("resolve", id, openedAt),
    actionError: actionError ?? listError,
    testResult,
    busyAction,
    rulePendingDelete,
    setRulePendingDelete,
    refresh,
    loadIncidents,
    ackIncident: (id: string, openedAt: string) => updateIncident("ack", id, openedAt),
    toggleRule,
    deleteRule,
    triggerNow,
    ensureDefaults,
    testRule,
  };
}
