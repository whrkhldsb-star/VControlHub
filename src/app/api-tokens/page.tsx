import { headers } from "next/headers";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { getApiTokenManager } from "@/lib/api-token/service";
import { config } from "@/lib/config/env";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { resolveWebDavPublicOrigin } from "@/lib/webdav/public-origin";
import { ApiTokenManagerClient } from "./api-token-manager-client";
import { PageShell } from "@/components/page-shell";

export const dynamic = "force-dynamic";

export default async function Page() {
  const locale = await getServerLocale();
  const session = await requirePagePermission("api-token:manage", { redirectTo: "/api-tokens" });
  const pageSize = 25;
  const { page, allowedScopes, canSkipApproval, currentCustomerName } = await getApiTokenManager(session, pageSize);
  // Where an agent reaches the MCP endpoint: the configured public URL, else what this request says about itself.
  const { origin, source } = resolveWebDavPublicOrigin({ baseUrl: config.app.baseUrl, headers: await headers() });
  return (
    <PageShell>
      <ApiTokenManagerClient
        key={session.userId}
        header={{ eyebrow: t("apiTokensPage.eyebrow", locale), title: t("apiTokensPage.title", locale), description: t("apiTokensPage.desc", locale) }}
        initialPage={page} pageSize={pageSize} allowedScopes={allowedScopes} currentCustomerName={currentCustomerName}
        canSkipApproval={canSkipApproval}
        publicOrigin={{ origin, source }} />
    </PageShell>
  );
}
