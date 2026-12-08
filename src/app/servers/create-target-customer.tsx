"use client";

import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

/** The customer a create form of this tab writes to, as the server rendered it. */
export type CreateTargetCustomer = { teamId: string | null; name: string | null };

/**
 * Names the customer a new VPS or SSH key will belong to and sends the id the
 * tab was rendered with. The active customer is a browser-wide cookie: without
 * the id, a tab left open across a switch in another tab would create the
 * resource under the other customer. The action compares it to the session.
 */
export function CreateTargetCustomerField({ target }: { target?: CreateTargetCustomer }) {
	const { t } = useI18n();
	if (!target) return null;
	return (
		<>
			<input type="hidden" name="expectedTeamId" value={target.teamId ?? ""} />
			{target.teamId ? (
				<p className="text-xs text-[var(--text-secondary)]" data-testid="create-target-customer">
					{t("serversPage.create.targetCustomer")}
					{t("common.colon")}
					<strong className="font-semibold text-[var(--text-primary)]">{target.name ?? target.teamId}</strong>
				</p>
			) : (
				<Notice tone="warning" compact data-testid="create-target-customer">
					{t("serversPage.create.targetCustomerMissing")}
				</Notice>
			)}
		</>
	);
}
