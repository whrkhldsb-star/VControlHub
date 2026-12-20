"use client";

import { useCallback, useRef, useState } from "react";

import { useToast } from "@/components/toast-provider";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";

import type { AlertIncident, AlertRule, TestDelivery } from "./alert-rule-types";

type IncidentPage = { incidents?: AlertIncident[]; nextCursor?: string | null };

/**
 * What a test send amounted to. "Succeeded" is only true when a channel took the message: a rule whose
 * every channel was skipped (no webhook address, a channel the customer may not use) reached nobody.
 */
export function testOutcome(deliveries: ReadonlyArray<Pick<TestDelivery, "status">>): "sent" | "skipped" | "failed" {
	if (deliveries.some((delivery) => delivery.status === "failed")) return "failed";
	return deliveries.some((delivery) => delivery.status === "sent") ? "sent" : "skipped";
}

/**
 * How the result of a test send reads: delivered everywhere, partly, nowhere because every channel
 * failed, or nowhere because every channel was skipped. The last two used to share the green "test sent".
 */
export type TestSummary = "sent" | "partial" | "failed" | "skipped";

export function testSummary(deliveries: ReadonlyArray<Pick<TestDelivery, "status">>): TestSummary {
	const sent = deliveries.some((delivery) => delivery.status === "sent");
	const failed = deliveries.some((delivery) => delivery.status === "failed");
	if (sent) return failed ? "partial" : "sent";
	return failed ? "failed" : "skipped";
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
	const [rules, setRules] = useState(initialRules);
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
	const [showCreate, setShowCreate] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [testResult, setTestResult] = useState<{
		ruleName: string;
		deliveries: TestDelivery[];
		summary?: TestSummary;
	} | null>(null);
	const [incidentsLoadingMore, setIncidentsLoadingMore] = useState(false);
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const busyActionRef = useRef<string | null>(null);
	const [rulePendingDelete, setPendingDelete] = useState<AlertRule | null>(null);
	/**
	 * Opens the delete question for a rule, or closes it. A failure of the last attempt goes with it: it is
	 * shown in that dialog, and is not news for the next rule or for a deletion that was given up.
	 */
	const setRulePendingDelete = useCallback((rule: AlertRule | null) => {
		setActionError(null);
		setPendingDelete(rule);
	}, []);

	const beginBusy = useCallback((key: string) => {
		if (busyActionRef.current) return false;
		busyActionRef.current = key;
		setBusyAction(key);
		return true;
	}, []);

	const endBusy = useCallback(() => {
		busyActionRef.current = null;
		setBusyAction(null);
	}, []);

	const errorText = useCallback(
		(error: unknown, fallbackKey: string) =>
			getErrorMessage(error, t(fallbackKey)),
		[t],
	);

	/**
	 * Re-read the rule list.
	 *
	 * Reports its own failure rather than only rejecting. Every caller inside this
	 * hook wraps it in a try/catch, but the create-form's close handler calls it as
	 * a bare `void refresh()` (alert-rule-list-client.tsx) — there a rejection was
	 * swallowed entirely, so a rule the user had just created appeared to have not
	 * been created at all, with no indication that only the refresh had failed.
	 * Still rethrows so the wrapped callers keep attributing the error to their own
	 * action ("failed to toggle") instead of the generic reload message.
	 */
	const refresh = useCallback(async () => {
		try {
			const rules: AlertRule[] = [];
			let after: string | null = null;
			do {
				const url: string = after ? "/api/alert-rules?after=" + encodeURIComponent(after) : "/api/alert-rules";
				const page = await api.get<{ rules?: AlertRule[]; nextCursor?: string | null }>(url);
				rules.push(...(page?.rules ?? []));
				after = page?.nextCursor ?? null;
			} while (after);
			setRules(rules);
		} catch (error) {
			setActionError(getErrorMessage(error, t("alertRulesPage.error.refresh")));
			throw error;
		}
	}, [t]);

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
	}, [canViewIncidents, page, incidentsLoading, incidentsLoadingMore, incidentStatus, setData, t]);

	const ackIncident = useCallback(
		async (incidentId: string, openedAt: string) => {
			if (!beginBusy(`ack:${incidentId}`)) return;
			// A failure of an earlier action is not news about this one.
			setActionError(null);
			try {
				await api.post("/api/alert-incidents", { incidentId, openedAt });
				addToast("success", t("alertRulesPage.incidents.acked"));
				await loadIncidents();
			} catch (error) {
				setActionError(getErrorMessage(error, t("alertRulesPage.error.ack")));
			} finally {
				endBusy();
			}
		},
		[addToast, beginBusy, endBusy, loadIncidents, t],
	);

	/** Close an incident by hand; a later check that still matches opens it again. */
	const resolveIncident = useCallback(
		async (incidentId: string, openedAt: string) => {
			if (!beginBusy(`resolve:${incidentId}`)) return;
			// As for an acknowledgement: an earlier failure is not news about this action.
			setActionError(null);
			try {
				await api.post("/api/alert-incidents", { incidentId, openedAt, action: "resolve" });
				addToast("success", t("alertRulesPage.incidents.resolvedToast"));
				await loadIncidents();
			} catch (error) {
				setActionError(getErrorMessage(error, t("alertRulesPage.error.resolve")));
			} finally {
				endBusy();
			}
		},
		[addToast, beginBusy, endBusy, loadIncidents, t],
	);

	const toggleRule = useCallback(
		async (id: string, enabled: boolean) => {
			if (!beginBusy(`toggle:${id}`)) return;
			setActionError(null);
			setTestResult(null);
			try {
				await api.patch("/api/alert-rules", { id, enabled });
				await refresh();
			} catch (error) {
				setActionError(errorText(error, "alertRulesPage.error.toggle"));
			} finally {
				endBusy();
			}
		},
		[beginBusy, endBusy, refresh, errorText],
	);

	const deleteRule = useCallback(
		async (id: string) => {
			if (!beginBusy(`delete:${id}`)) return;
			setActionError(null);
			setTestResult(null);
			try {
				await api.delete(`/api/alert-rules?id=${encodeURIComponent(id)}`);
				setPendingDelete(null);
				await refresh();
			} catch (error) {
				setActionError(errorText(error, "alertRulesPage.error.delete"));
			} finally {
				endBusy();
			}
		},
		[beginBusy, endBusy, refresh, errorText],
	);

	const triggerNow = useCallback(async () => {
		if (!beginBusy("trigger")) return;
		setActionError(null);
		setTestResult(null);
		try {
			await api.put("/api/alert-rules");
			addToast("success", t("alertRulesPage.toast.triggered"));
			// The evaluation opens, escalates and resolves incidents: both lists are stale after it.
			await Promise.all([refresh(), loadIncidents()]);
		} catch (error) {
			setActionError(errorText(error, "alertRulesPage.error.trigger"));
		} finally {
			endBusy();
		}
	}, [addToast, beginBusy, endBusy, loadIncidents, refresh, t, errorText]);

	const ensureDefaults = useCallback(async () => {
		if (!beginBusy("defaults")) return;
		setActionError(null);
		setTestResult(null);
		try {
			const data = await api.patch<{ rules?: AlertRule[]; created?: number }>("/api/alert-rules", { ensureDefaults: true });
			if (Array.isArray(data?.rules)) {
				setRules(data.rules);
			} else {
				await refresh();
			}
			const created = Number(data?.created ?? 0);
			if (!created && !data.rules?.length) {
				addToast("warning", t("alertRulesPage.toast.defaultsUnavailable"));
				return;
			}
			addToast(
				"success",
				created > 0
					? t("alertRulesPage.toast.defaultsCreated", { count: created })
					: t("alertRulesPage.toast.defaultsExists"),
			);
		} catch (error) {
			setActionError(errorText(error, "alertRulesPage.error.defaults"));
		} finally {
			endBusy();
		}
	}, [addToast, beginBusy, endBusy, refresh, t, errorText]);

	const testRule = useCallback(
		async (rule: AlertRule) => {
			if (!beginBusy(`test:${rule.id}`)) return;
			setActionError(null);
			setTestResult(null);
			try {
				const data = await api.patch<{ deliveries?: TestDelivery[] }>("/api/alert-rules", { testId: rule.id });
				const deliveries = Array.isArray(data?.deliveries) ? data?.deliveries : [];
				const summary = testSummary(deliveries);
				setTestResult({ ruleName: rule.name, deliveries, summary });
				// Green only when a channel took the message; every channel failing is an error, not "partly".
				addToast(
					summary === "sent" ? "success" : summary === "failed" ? "error" : "warning",
					t(
						summary === "sent"
							? "alertRulesPage.toast.testSucceeded"
							: summary === "skipped"
								? "alertRulesPage.toast.testSkipped"
								: summary === "failed"
									? "alertRulesPage.toast.testFailed"
									: "alertRulesPage.toast.testPartial",
					),
				);
			} catch (error) {
				setActionError(errorText(error, "alertRulesPage.error.test"));
			} finally {
				endBusy();
			}
		},
		[addToast, beginBusy, endBusy, t, errorText],
	);

	return {
		rules,
		setRules,
		incidents,
		incidentsLoading,
		incidentsLoaded: page !== null,
		incidentsHasMore: Boolean(page?.nextCursor),
		incidentStatus,
		setIncidentStatus,
		linkedId,
		incidentsLoadingMore,
		loadMoreIncidents,
		resolveIncident,
		showCreate,
		setShowCreate,
		actionError: actionError ?? listError,
		setActionError,
		testResult,
		setTestResult,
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
	};
}
