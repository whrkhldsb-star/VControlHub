"use client";

import { SubmitButton } from "@/components/submit-button";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServerOverviewDetailsServer } from "./server-overview-details";
import { useServerForm } from "./use-server-form";

export function ServerSetupStatus({ server, canRepair }: { server: ServerOverviewDetailsServer; canRepair: boolean }) {
  const { t } = useI18n();
  const [check, recheck] = useServerForm("recheck");
  return <Notice tone="warning" title={t("serversPage.command.nodeSetupIncomplete")}>
    <p className="break-words">{check.error || (check.warning && check.success) || server.onboardingLastError}</p>
    {canRepair && server.storageNode && <form action={recheck} className="mt-2">
      <input type="hidden" name="serverId" value={server.id} />
      <SubmitButton variant="secondary" pendingLabel={t("serversPage.create.detecting")}>
        {t("serversPage.setup.recheck")}
      </SubmitButton>
    </form>}
  </Notice>;
}
