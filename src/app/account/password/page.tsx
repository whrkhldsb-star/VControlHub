import { requireSession } from "@/lib/auth/require-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadPasswordPolicy } from "@/lib/auth/password-policy";
import { ButtonLink } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { t, getServerLocale } from "@/lib/i18n/translations";
import { PageShell, PageHeader } from "@/components/page-shell";

import { ChangePasswordForm } from "./change-password-form";
import { passwordPolicyRules } from "./policy-rules";

export const dynamic = "force-dynamic";

export default async function AccountPasswordPage() {
  const session = await requireSession("/account/password");
  // The shared-account tip points to user management only for someone who can create accounts there.
  const canManageUsers = sessionHasPermission(session, "user:manage");
  const locale = await getServerLocale();
  // An account handed a temporary password lands here and nowhere else until it is changed: say why, and which
  // rules the new password must meet, before the first refusal does.
  const forced = session.mustChangePassword === true;
  const policy = await loadPasswordPolicy().catch(() => null);
  const rules = policy ? passwordPolicyRules(policy, locale, forced) : [];

  return (
    <PageShell width="narrow">
      <PageHeader eyebrow={t("accountPasswordPage.eyebrow", locale)} title={t("accountPasswordPage.title", locale)} description={t("accountPasswordPage.description", locale)} className="mb-8" />

      {forced ? (
        <Notice tone="warning" title={t("accountPasswordPage.forced.title", locale)} className="mb-6" data-testid="forced-password-change">
          <p>{t("accountPasswordPage.forced.body", locale)}</p>
        </Notice>
      ) : null}

      <section className="grid gap-6 lg:grid-cols-[1.1fr_0.9fr]">
        <ChangePasswordForm />

        <aside data-card className="self-start">
          {rules.length > 0 ? (
            <div className="mb-5" data-testid="password-policy-rules">
              <h2 className="ui-title-section">{t("accountPasswordPage.policy.title", locale)}</h2>
              <ul className="mt-3 list-disc space-y-2 pl-5 text-sm leading-6 text-[var(--text-secondary)] marker:text-[var(--text-muted)]">
                {rules.map((rule) => <li key={rule}>{rule}</li>)}
              </ul>
            </div>
          ) : null}
          <h2 className="ui-title-section">{t("accountPasswordPage.securityTips", locale)}</h2>
          <ul className="mt-4 list-disc space-y-3 pl-5 text-sm leading-7 text-[var(--text-secondary)] marker:text-[var(--text-muted)]">
            <li>{t("accountPasswordPage.tip1", locale)}</li>
            <li>{t("accountPasswordPage.tip2", locale)}</li>
            <li>{t("accountPasswordPage.tip3", locale)}</li>
          </ul>
          <div className="mt-4 flex flex-wrap gap-2">
            <ButtonLink href="/account/security" variant="secondary" size="sm">
              {t("accountPasswordPage.link.security", locale)}
            </ButtonLink>
            {canManageUsers ? (
              <ButtonLink href="/users" variant="secondary" size="sm">
                {t("accountPasswordPage.link.users", locale)}
              </ButtonLink>
            ) : null}
          </div>
        </aside>
      </section>
    </PageShell>
  );
}
