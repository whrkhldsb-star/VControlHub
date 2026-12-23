"use client";

import { useState } from "react";
import { ActionButton } from "@/components/action-button";
import { announceCustomerScope } from "@/components/customer-switcher";
import { Notice } from "@/components/ui-primitives";
import { useSessionGate } from "@/lib/auth/session-context";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

/**
 * Another customer's record answers like one that does not exist. An administrator who has a customer selected and
 * follows a link to it would take the link for broken: one press looks again among all customers. A page that lists
 * only the selected customer's rows (the platform's alert rules) offers the same press with its own words, or none
 * (`text={null}`) where its own sentence says it already.
 */
export function LookInAllCustomers({ text, label }: { text?: string | null; label?: string } = {}) {
	const { t } = useI18n();
	const { roles, currentTeamId } = useSessionGate();
	const [switching, setSwitching] = useState(false);
	const [error, setError] = useState("");
	if (!roles.includes("admin") || !currentTeamId) return null;
	async function look() {
		setSwitching(true);
		setError("");
		try {
			await api.post("/api/teams/switch", { teamId: null });
			announceCustomerScope(null, null);
			window.location.reload();
		} catch (cause) {
			setError(getErrorMessage(cause, t("nav.customerSwitchFailed")));
			setSwitching(false);
		}
	}
	return (
		<div className="flex flex-col items-center gap-2 text-center text-sm text-[var(--text-secondary)]">
			{text === null ? null : <p>{text ?? t("notFound.otherCustomer")}</p>}
			<ActionButton size="sm" variant="secondary" loading={switching} onClick={() => void look()}>{label ?? t("notFound.lookInAll")}</ActionButton>
			{error ? <Notice tone="danger" compact>{error}</Notice> : null}
		</div>
	);
}
