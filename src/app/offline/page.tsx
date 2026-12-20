import { StatusScreen } from "@/components/page-shell";
import { Radio } from "@/components/icons";
import { toHtmlLang } from "@/lib/i18n/locale-format";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { RetryLink } from "./retry-link";

// The worker stores just this public article. Resolve every label on the
// server because the browser translation catalog might never load.
export default async function OfflinePage() {
  const locale = await getServerLocale();

  return (
    <article data-offline-document={toHtmlLang(locale)}>
      <StatusScreen
        className="min-h-dvh"
        titleId="offline-title"
        icon={<Radio />}
        eyebrow={t("pwa.offline.eyebrow", locale)}
        title={t("pwa.offline.title", locale)}
        description={t("pwa.offline.description", locale)}
        details={
          <p data-inset className="px-4 py-3 text-left text-xs leading-relaxed text-[var(--text-muted)]">
            {t("pwa.offline.securityNotice", locale)}
          </p>
        }
        actions={
          <>
            <RetryLink label={t("pwa.offline.retry", locale)} busyLabel={t("pwa.offline.retrying", locale)} />
            <a href="/dashboard" data-action-button="" data-variant="secondary" data-size="lg">
              {t("pwa.offline.tryDashboard", locale)}
            </a>
          </>
        }
      />
    </article>
  );
}
