"use client";

import { ButtonLink } from "@/components/action-button";
import { Card } from "@/components/page-shell";
import { useI18n } from "@/lib/i18n/use-locale";

/** Entry to the status board management page from the monitoring settings. */
export function PublicStatusSettingsLink() {
  const { t } = useI18n();
  return (
    <Card as="section" id="public-status-board" padding="lg" title={t("publicStatusAdmin.settingsLink.title")}
      description={t("publicStatusAdmin.settingsLink.desc")}
      actions={<ButtonLink href="/public-status" variant="outline" size="sm">{t("publicStatusAdmin.settingsLink.open")}</ButtonLink>} />
  );
}
