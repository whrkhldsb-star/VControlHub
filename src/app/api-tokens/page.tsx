import { requirePagePermission } from "@/lib/auth/page-guard";
import { getApiTokenManager } from "@/lib/api-token/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { ApiTokenManagerClient } from "./api-token-manager-client";
import { PageShell } from "@/components/page-shell";

export const dynamic = "force-dynamic";

export default async function Page() {
	const locale = await getServerLocale();
	const session = await requirePagePermission("api-token:manage", { redirectTo: "/api-tokens" });
	const pageSize = 25;
	const { page, allowedScopes, currentCustomerName } = await getApiTokenManager(session, pageSize);
	return (
		<PageShell>
			<ApiTokenManagerClient
				key={session.userId}
				header={{ eyebrow: t("apiTokensPage.eyebrow", locale), title: t("apiTokensPage.title", locale), description: t("apiTokensPage.desc", locale) }}
				initialPage={page} pageSize={pageSize} allowedScopes={allowedScopes} currentCustomerName={currentCustomerName} />
		</PageShell>
	);
}
