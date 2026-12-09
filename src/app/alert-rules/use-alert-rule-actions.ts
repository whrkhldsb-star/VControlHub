"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useToast } from "@/components/toast-provider";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";

import type { AlertIncident, AlertRule, TestDelivery } from "./alert-rule-types";

/**
 * What a test send amounted to. "Succeeded" is only true when a channel took the message: a rule whose
 * every channel was skipped (no webhook address, a channel the customer may not use) reached nobody.
 */
export function testOutcome(deliveries: ReadonlyArray<Pick<TestDelivery, "status">>): "sent" | "skipped" | "failed" {
	if (deliveries.some((delivery) => delivery.status === "failed")) return "failed";
	return deliveries.some((delivery) => delivery.status === "sent") ? "sent" : "skipped";
}

export function useAlertRuleActions({
	initialRules,
	canManage,
	canViewIncidents = canManage,
}: {
	initialRules: AlertRule[];
	canManage: boolean;
	/** Alert managers, and the on-call accounts that read and acknowledge their own rules' incidents. */
	canViewIncidents?: boolean;
}) {
	const { t } = useI18n();
	const { addToast } = useToast();
	const [rules, setRules] = useState(initialRules);
	const [incidents, setIncidents] = useState<AlertIncident[]>([]);
	const [incidentsLoading, setIncidentsLoading] = useState(false);
	/** False until the first list arrived: "not in the list" cannot be said about a list not read yet. */
	const [incidentsLoaded, setIncidentsLoaded] = useState(false);
	const [showCreate, setShowCreate] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [testResult, setTestResult] = useState<{
		ruleName: string;
		deliveries: TestDelivery[];
	} | null>(null);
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
				const page = await csrfFetch(url);
				rules.push(...(page?.rules ?? []));
				after = page?.nextCursor ?? null;
			} while (after);
			setRules(rules);
		} catch (error) {
			setActionError(getErrorMessage(error, t("alertRulesPage.error.refresh")));
			throw error;
		}
	}, [t]);

	const loadIncidents = useCallback(async () => {
		if (!canViewIncidents) return;
		setIncidentsLoading(true);
		try {
			const data = await csrfFetch("/api/alert-incidents");
			setIncidents((data?.incidents ?? []) as AlertIncident[]);
			setIncidentsLoaded(true);
		} catch (error) {
			setActionError(getErrorMessage(error, t("alertRulesPage.error.loadIncidents")));
		} finally {
			setIncidentsLoading(false);
		}
	}, [canViewIncidents, t]);

	/* eslint-disable react-hooks/set-state-in-effect -- bootstrap open incidents panel */
	useEffect(() => {
		void loadIncidents();
	}, [loadIncidents]);
	/* eslint-enable react-hooks/set-state-in-effect */

	const ackIncident = useCallback(
		async (incidentId: string, openedAt: string) => {
			if (!beginBusy(`ack:${incidentId}`)) return;
			// A failure of an earlier action is not news about this one.
			setActionError(null);
			try {
				await csrfFetch("/api/alert-incidents", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ incidentId, openedAt }),
				});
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

	const toggleRule = useCallback(
		async (id: string) => {
			if (!beginBusy(`toggle:${id}`)) return;
			setActionError(null);
			setTestResult(null);
			try {
				await csrfFetch("/api/alert-rules", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ toggleId: id }),
				});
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
				await csrfFetch(`/api/alert-rules?id=${encodeURIComponent(id)}`, { method: "DELETE" });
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
			await csrfFetch("/api/alert-rules", { method: "PUT" });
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
			const data = await csrfFetch("/api/alert-rules", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ensureDefaults: true }),
			});
			if (Array.isArray(data?.rules)) {
				setRules(data.rules);
			} else {
				await refresh();
			}
			const created = Number(data?.created ?? 0);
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
				const data = await csrfFetch("/api/alert-rules", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ testId: rule.id }),
				});
				const deliveries = Array.isArray(data?.deliveries) ? data?.deliveries : [];
				setTestResult({ ruleName: rule.name, deliveries });
				const outcome = testOutcome(deliveries);
				addToast(
					outcome === "sent" ? "success" : "warning",
					t(
						outcome === "sent"
							? "alertRulesPage.toast.testSucceeded"
							: outcome === "skipped"
								? "alertRulesPage.toast.testSkipped"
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
		incidentsLoaded,
		showCreate,
		setShowCreate,
		actionError,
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
