import { cloneElement, type CSSProperties, Suspense } from "react";
import brandStyles from "./settings/platform-brand.module.css";
import type { Metadata, Viewport } from "next";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";
import { resolvePlatformLogo } from "@/lib/settings/platform-logo";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

import { PreferenceCacheSession } from "@/lib/preferences/cache-session";
import { SidebarLoader } from "@/components/sidebar-loader";
import { CustomerScopeGuard } from "@/components/customer-scope-guard";
import { ToastProvider } from "@/components/toast-provider";
import { StorageUploadProvider, StorageUploadStatus } from "@/components/storage/storage-upload-provider";
import { MobileNav } from "@/components/mobile-nav";
import { GlobalSearch } from "@/components/global-search";
import { AppTopbar } from "@/components/app-topbar";
import { BrandTile } from "@/components/nav-icons";
import { LanguageToggle } from "@/components/language-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { SignOutButton } from "@/components/sign-out-button";
import { UrgentAnnouncements } from "@/components/announcements/urgent-announcements";
import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { SkipLink } from "@/components/skip-link";
import { navItems } from "@/components/nav-items";
import { NavigationVisibilityProvider } from "@/components/navigation-visibility";
import { PwaRegister } from "@/components/pwa-register";
import { SentryProvider } from "@/components/sentry-provider";
import { I18nProvider, PageCatalog } from "@/lib/i18n/provider";
import { RouteLoading } from "@/components/skeleton";
import { ThemeProvider } from "@/lib/theme/provider";
import { SshTerminalProvider } from "@/components/ssh-terminal-context";
import { getAppMetadataTitle, getAppDescription } from "@/lib/branding";
import { getAppName } from "@/lib/settings/app-identity";
import { readPrefixedCookieFromStore } from "@/lib/auth/cookie-prefix";
import { getSessionCookieName } from "@/lib/auth/session";
import { EMPTY_GATE, gateFromRoles } from "@/lib/auth/session-gate";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { getCurrentSession } from "@/lib/auth/server-session";
import { loadSidebarDeclaredPermissions } from "@/lib/auth/declared-permissions";
import { type Locale } from "@/lib/i18n/translations";
import { type Theme } from "@/lib/theme/use-theme";
import { cookies, headers } from "next/headers";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export async function generateMetadata(): Promise<Metadata> {
  const { name, logo: source } = await getPlatformDefaults();
  const logo = source && await resolvePlatformLogo(source, (await headers()).get("host"));
  return { title: name ?? getAppMetadataTitle(), description: getAppDescription(), ...(logo ? { icons: { icon: logo } } : {}) };
}

// On Android the on-screen keyboard shrinks the page instead of covering it,
// so a full-height surface such as the SSH terminal keeps its prompt in view.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const cookieStore = await cookies();
  const headerStore = await headers();
  const nonce = headerStore.get("x-nonce") ?? undefined;
  const hasSessionCookie = Boolean(readPrefixedCookieFromStore(cookieStore, getSessionCookieName()));
  const isPublicAuthPage = headerStore.get("x-vcontrolhub-public-auth-page") === "1";
  const localeCookie = cookieStore.get("vps-locale")?.value;
  const themeCookie = cookieStore.get("vps-theme")?.value;
  const sidebarCollapsed = cookieStore.get("vch-sidebar")?.value === "collapsed";
  // Visitors without a preference cookie get the platform defaults from settings.
  const platformDefaults = await getPlatformDefaults();
  const initialLocale: Locale = localeCookie === "en" || localeCookie === "zh" ? localeCookie : platformDefaults.locale;
  const initialTheme: Theme = themeCookie === "light" || themeCookie === "dark" ? themeCookie : platformDefaults.theme;

  // Build a `SessionGate` server-side so the entire
  // authenticated chrome (sidebar + global search + mobile nav) shares the
  // same permission context. `getCurrentSession()` is React-cached so the
  // HMAC verify happens at most once per request even though SidebarLoader
  // also calls it. Empty gate when the cookie is missing / invalid → fail-
  // safe (every `can()` returns false → UI elements disappear).
  const session = hasSessionCookie && !isPublicAuthPage ? await getCurrentSession() : null;
  const shouldRenderAuthenticatedChrome = Boolean(session && !session.mustChangePassword);
  // A protected page can start streaming before its guard redirects an expired session.
  const canRegisterPwa = headerStore.get("x-vcontrolhub-protected-page") !== "1" || Boolean(session);
  // The sidebar loader supplies the authorized navigation and service links.
  // Its AppSidebar already accepts the brand name as a server-resolved prop.
  const sidebar = shouldRenderAuthenticatedChrome ? await SidebarLoader() : null;
  const logo = await resolvePlatformLogo(platformDefaults.logo, headerStore.get("host"));
  const brandStyle = logo ? {
    "--platform-logo": `url(${JSON.stringify(logo)})`,
  } as CSSProperties : undefined;
  const sessionGate = session ? gateFromRoles(session.roles, session.permissions, session.currentTeamId) : EMPTY_GATE;
  // Same permission map as SidebarLoader so search cannot list routes the user cannot open.
  const declaredPermissionsByHref = shouldRenderAuthenticatedChrome
    ? loadSidebarDeclaredPermissions(navItems.map((item) => item.href))
    : {};
  const page = session ? (
    <Suspense fallback={<RouteLoading />}>
      <PageCatalog>{children}</PageCatalog>
    </Suspense>
  ) : children;

  return (
    <html
      lang={initialLocale === "zh" ? "zh-CN" : "en"}
      data-locale={initialLocale}
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased ${initialTheme === "light" ? "light" : ""}`}
      data-preferences-user={session?.userId ?? ""}
      data-preferences-team={session?.currentTeamId ?? ""}
      data-sidebar={sidebarCollapsed ? "collapsed" : "expanded"}
      suppressHydrationWarning
    >
      <head>
        <meta name="session-cookie-name" content={getSessionCookieName()} />
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html:
              "globalThis.__zod_globalConfig={...(globalThis.__zod_globalConfig??{}),jitless:true};",
          }}
        />
      </head>
      <body className={`min-h-full ${brandStyle ? brandStyles.customLogo : ""}`} style={brandStyle}>
        <ThemeProvider initialTheme={initialTheme}>
          <I18nProvider initialLocale={initialLocale} scope={session ? "shell" : "public"}>
            {session?.mustChangePassword ? (
              <div className="mx-auto max-w-2xl">
                <header className="flex items-center gap-1 px-4 py-3 sm:px-6 lg:px-8">
                  <BrandTile size={28} />
                  <span className="ml-1 min-w-0 flex-1 truncate font-semibold">{platformDefaults.name ?? getAppName()}</span>
                  <LanguageToggle />
                  <ThemeToggle />
                  <div className="shrink-0 [&>button]:min-h-11"><SignOutButton /></div>
                </header>
                <main id="main-content" tabIndex={-1}>{page}</main>
              </div>
            ) : <>
            <PreferenceCacheSession userId={session?.userId ?? null} />
            <SentryProvider />
            <ToastProvider>
              <StorageUploadProvider key={`${session?.userId ?? "anonymous"}:${session?.currentTeamId ?? "personal"}`} scope={`${session?.userId ?? "anonymous"}:${session?.currentTeamId ?? "personal"}`}>
              <SshTerminalProvider>
              {shouldRenderAuthenticatedChrome ? <SkipLink /> : null}
              {/* One gate for the whole shell: the topbar's notification bell and the pages read it too (outside any
                  provider they saw an empty gate, which switched off opening another customer's notification). */}
              <SessionGateProvider value={sessionGate}>
              <NavigationVisibilityProvider hiddenPages={shouldRenderAuthenticatedChrome ? platformDefaults.hiddenPages : undefined}>
              <div data-app-shell className="flex min-h-dvh min-w-0">
                {sidebar && platformDefaults.name ? cloneElement(sidebar, { appName: platformDefaults.name }) : sidebar}
                <div className="flex min-w-0 flex-1 flex-col">
                  {shouldRenderAuthenticatedChrome ? <AppTopbar appName={platformDefaults.name ?? getAppName()} /> : null}
                  {canRegisterPwa && <PwaRegister />}
                  <main
                    id="main-content"
                    tabIndex={-1}
                    className={`min-w-0 flex-1 overflow-x-clip outline-none ${shouldRenderAuthenticatedChrome ? "pb-[calc(4.25rem+env(safe-area-inset-bottom))] lg:pb-0" : ""}`}
                  >
                    {shouldRenderAuthenticatedChrome && session ? <UrgentAnnouncements key={session.userId} userId={session.userId} /> : null}
                    <StorageUploadStatus />
                    {page}
                  </main>
                </div>
              </div>
              {shouldRenderAuthenticatedChrome && (
                <>
                  {/* The customer this tab was rendered for: a switch in another tab blocks it until it reloads. */}
                  {session ? <CustomerScopeGuard userId={session.userId} teamId={session.currentTeamId ?? null} /> : null}
                  <MobileNav declaredPermissionsByHref={declaredPermissionsByHref} />
                  <GlobalSearch declaredPermissionsByHref={declaredPermissionsByHref} />
                  <KeyboardShortcuts declaredPermissionsByHref={declaredPermissionsByHref} />
                </>
              )}
              </NavigationVisibilityProvider>
              </SessionGateProvider>
              </SshTerminalProvider>
              </StorageUploadProvider>
            </ToastProvider>
            </>}
          </I18nProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
