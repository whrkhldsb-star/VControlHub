import { firstSearchParam } from "@/lib/http/first-search-param";
import { getPublicLabel, getSiteName } from "@/lib/branding";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";
import { BrandTile } from "@/components/nav-icons";
import { LanguageToggle } from "@/components/language-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { LoginForm } from "./login-form";
import { AdminRecoveryHelp } from "./admin-recovery-help";
import { getServerLocale, t, type Locale } from "@/lib/i18n/translations";
import { headers } from "next/headers";
import { getTurnstileConfig } from "@/lib/auth/turnstile";
import { safeRelativeRedirectPath } from "@/lib/http/redirect-path";

export const dynamic = "force-dynamic";

type LoginPageProps = {
  searchParams?: Promise<{ next?: string | string[]; error?: string | string[]; minutes?: string | string[]; detail?: string | string[] }>;
};

/**
 * What the sign-in route says was wrong with the form itself (`detail`), as one of these codes. Anything else
 * in the address is ignored: text from the URL is never printed as if the application said it.
 */
const LOGIN_ERROR_DETAILS: Record<string, string> = {
  username_required: "login.error.detail.usernameRequired",
  username_too_long: "login.error.detail.usernameTooLong",
  password_required: "login.error.detail.passwordRequired",
};

function resolveErrorMessage(locale: Locale, error?: string, rawMinutes?: string, detail?: string) {
  // Shown inside the message: a number or nothing. Any other text in the URL would be printed as
  // if the application said it.
  const minutes = rawMinutes && /^\d{1,4}$/.test(rawMinutes) ? rawMinutes : undefined;
  if (error === "invalid") {
    const detailKey = detail && Object.hasOwn(LOGIN_ERROR_DETAILS, detail) ? LOGIN_ERROR_DETAILS[detail] : undefined;
    return t(detailKey ?? "login.error.invalid", locale);
  }
  if (error === "system") {
    return t("login.error.system", locale);
  }
  if (error === "captcha") {
    return t("login.error.captcha", locale);
  }
  if (error === "rate_limited") {
    return t("login.error.rateLimited", locale);
  }
  if (error === "expired") {
    // The two-factor step timed out (/login/verify-2fa sends the person back here).
    return t("login.verify2faExpired", locale);
  }
  if (error === "locked") {
    // The lock lasts 15 minutes unless the URL says how many are left.
    return t("login.error.locked", locale, { count: minutes ?? 15 });
  }
  return undefined;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const resolvedSearchParams = (await searchParams) ?? {};
  const nextPath = safeRelativeRedirectPath(resolvedSearchParams.next);
  const locale = await getServerLocale();
  const error = resolveErrorMessage(locale, firstSearchParam(resolvedSearchParams.error), firstSearchParam(resolvedSearchParams.minutes), firstSearchParam(resolvedSearchParams.detail));
  // Server component: read the live environment so tests and runtime config
  // changes are reflected. Client components use the inlined public value.
  const publicLabel = getPublicLabel(process.env);
  const turnstile = await getTurnstileConfig().catch(() => null);
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const siteName = (await getPlatformDefaults()).name ?? getSiteName();

  return (
    <div className="relative min-h-screen overflow-hidden text-[var(--text-primary)]">
      {/* Background effects */}
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,var(--accent-bg),transparent_50%),radial-gradient(circle_at_bottom_left,color-mix(in_srgb,var(--accent)_6%,transparent),transparent_35%),var(--page-bg)]" />
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[var(--border-strong)] to-transparent" />

      {/* Grid pattern overlay */}
      <div
        className="absolute inset-0 opacity-[0.015] light:opacity-[0.045]"
        style={{
          backgroundImage:
            "linear-gradient(color-mix(in srgb, var(--text-primary) 18%, transparent) 1px, transparent 1px), linear-gradient(90deg, color-mix(in srgb, var(--text-primary) 18%, transparent) 1px, transparent 1px)",
          backgroundSize: "60px 60px",
        }}
      />

      <div className="relative mx-auto flex min-h-screen w-full max-w-lg px-4 py-4 sm:px-6 lg:max-w-6xl lg:items-center lg:px-10 lg:py-20">
        <div className="grid w-full min-w-0 content-start gap-5 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-x-12 lg:gap-y-4">
          <header className="flex min-w-0 items-center gap-2 lg:block lg:max-w-xl lg:self-end">
            <BrandTile size={36} />
            <h1 className="min-w-0 flex-1 text-balance text-lg font-semibold [overflow-wrap:anywhere] lg:mt-6 lg:text-6xl">
              {siteName}
            </h1>
            <div className="flex shrink-0 items-center gap-1 lg:absolute lg:right-6 lg:top-6">
              <ThemeToggle />
              <LanguageToggle />
            </div>
          </header>

          <section data-card="" className="min-w-0 p-5 sm:p-8 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-center light:bg-white">
            <div className="mb-6">
              <p className="text-xs font-medium text-[var(--accent)]">{t("login.branding.signInTag", locale)}</p>
              <h2 className="ui-title-page mt-2.5">{t("login.branding.welcome", locale)}</h2>
              <p className="mt-2 text-sm text-[var(--text-secondary)]">{t("login.branding.subtitle", locale)}</p>
            </div>
            <LoginForm nextPath={nextPath} error={error} locale={locale} turnstileSiteKey={turnstile?.siteKey} nonce={nonce} />
            <p className="mt-5 text-xs leading-5 text-[var(--text-muted)]">{t("login.branding.accountHelp", locale)}</p>
            <AdminRecoveryHelp locale={locale} />
          </section>

          <section className="min-w-0 max-w-xl pb-6 lg:col-start-1 lg:row-start-2 lg:self-start lg:pb-0">
            <p className="max-w-md text-pretty text-sm leading-6 text-[var(--text-secondary)] [overflow-wrap:anywhere] lg:text-base lg:leading-7">
              {publicLabel ?? t("login.branding.tagline", locale)}
            </p>

            <div className="mt-4 grid gap-3 sm:grid-cols-3 lg:mt-10">
              <FeatureCard
                icon={
                  <svg width="20" height="20" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01" /></svg>
                }
                title={t("login.feature.vps.title", locale)}
                desc={t("login.feature.vps.desc", locale)}
              />
              <FeatureCard
                icon={
                  <svg width="20" height="20" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" /></svg>
                }
                title={t("login.feature.approval.title", locale)}
                desc={t("login.feature.approval.desc", locale)}
              />
              <FeatureCard
                icon={
                  <svg width="20" height="20" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 15a4 4 0 004 4h9a5 5 0 10-.926-9.937A5.5 5.5 0 0 0 8.5 9.5 5.5 5.5 0 0 0 3 15z" /></svg>
                }
                title={t("login.feature.cloud.title", locale)}
                desc={t("login.feature.cloud.desc", locale)}
              />
            </div>
          </section>

        </div>
      </div>
    </div>
  );
}

function FeatureCard({ icon, title, desc }: { icon: React.ReactNode; title: string; desc: string }) {
  return (
    <div data-tile="" className="p-3.5 transition hover:border-[var(--accent-border)] light:bg-white/95">
      <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-[var(--accent)]">
        {icon}
      </div>
      <div className="mt-2.5 text-sm font-semibold text-[var(--text-primary)]">{title}</div>
      <div className="mt-0.5 text-xs leading-5 text-[var(--text-muted)]">{desc}</div>
    </div>
  );
}
