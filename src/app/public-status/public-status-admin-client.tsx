"use client";

/**
 * Status board management: site settings and per-server publication.
 * Every server starts private; publishing needs an explicit public name.
 */
import { useState } from "react";
import { PageGuide } from "@/components/page-guide";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { type PublicSiteConfig } from "@/lib/public-status/site-config";
import { NodePublication } from "./public-status-node-publication";
import { SiteSettings } from "./public-status-site-settings";

export function PublicStatusAdminClient({ initialSite }: { initialSite: PublicSiteConfig }) {
  const { t } = useI18n();
  // What is saved, for the parts that describe the board as visitors get it.
  const [savedSite, setSavedSite] = useState(initialSite);
  return (
    <div className="flex flex-col gap-6">
      <Notice tone="info">{t("publicStatusAdmin.privacy")}</Notice>
      <PageGuide
        title={t("publicStatusAdmin.guide.title")}
        summary={t("publicStatusAdmin.guide.summary")}
        steps={[t("publicStatusAdmin.guide.step1"), t("publicStatusAdmin.guide.step2"), t("publicStatusAdmin.guide.step3")]}
        links={[{ href: "/status?preview=1", label: t("publicStatusAdmin.guide.preview") }]}
      />
      <SiteSettings initial={initialSite} saved={savedSite} onSaved={setSavedSite} t={t} />
      <NodePublication metrics={savedSite.metrics} t={t} />
    </div>
  );
}
