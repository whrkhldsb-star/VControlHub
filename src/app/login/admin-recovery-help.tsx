import { Disclosure } from "@/components/ui/disclosure";
import { t, type Locale } from "@/lib/i18n/translations";

const RECOVERY_GUIDE = "https://github.com/whrkhldsb-star/VControlHub/blob/main/docs/project-overview-and-user-guide.zh-CN.md#172-双因素认证";

export function AdminRecoveryHelp({ locale }: { locale: Locale }) {
  return (
    <Disclosure variant="inset" title={t("login.recovery.admin", locale)} className="mt-3">
      <p className="text-xs leading-5 text-[var(--text-secondary)]">{t("login.recovery.host", locale)}</p>
      <a href={RECOVERY_GUIDE} target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-xs leading-5 text-[var(--accent)] underline">
        {t("login.recovery.guide", locale)}
      </a>
    </Disclosure>
  );
}
