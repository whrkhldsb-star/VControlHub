import { type CSSProperties, Suspense } from "react";
import brandStyles from "./platform-brand.module.css";
import type { Metadata, Viewport } from "next";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";
import { resolvePlatformLogo } from "@/lib/settings/platform-logo";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

import { PreferenceCacheSession } from "@/lib/preferences/cache-session";
import { loadSidebarServices } from "@/components/sidebar-loader";
import { Workspace } from "@/components/workspace-entry";
import { ToastProvider } from "@/components/toast-provider";
import { BrandTile } from "@/components/nav-icons";
import { LanguageToggle } from "@/components/language-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { SignOutButton } from "@/components/sign-out-button";
import { navItems } from "@/components/nav-items";
import { PwaRegister } from "@/components/pwa-register";
import { SentryProvider } from "@/components/sentry-provider";
import { I18nProvider, PageCatalog } from "@/lib/i18n/provider";
import { RouteLoading } from "@/components/skeleton";
import { ThemeProvider } from "@/lib/theme/provider";
import { getAppMetadataTitle, getAppDescription } from "@/lib/branding";
import { getAppName } from "@/lib/settings/app-identity";
import { readPrefixedCookieFromStore } from "@/lib/auth/cookie-prefix";
import { getSessionCookieName } from "@/lib/auth/session";
import { gateFromRoles } from "@/lib/auth/session-gate";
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
  // Let Next defer metadata to the request before querying an installation that may still be migrating.
  const host = (await headers()).get("host");
  const { name, logo: source } = await getPlatformDefaults();
  const logo = source && resolvePlatformLogo(source, host);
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
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  const nonce = headerStore.get("x-nonce") ?? undefined;
  const hasSessionCookie = Boolean(readPrefixedCookieFromStore(cookieStore, getSessionCookieName()));
  const isPublicAuthPage = headerStore.get("x-vcontrolhub-public-auth-page") === "1";
  const localeCookie = cookieStore.get("vps-locale")?.value;
  const themeCookie = cookieStore.get("vps-theme")?.value;
  const sidebarCollapsed = cookieStore.get("vch-sidebar")?.value === "collapsed";
  // Visitors without a preference cookie get the platform defaults from settings.
  const [platformDefaults, session] = await Promise.all([
    getPlatformDefaults(),
    hasSessionCookie && !isPublicAuthPage ? getCurrentSession() : null,
  ]);
  const initialLocale: Locale = localeCookie === "en" || localeCookie === "zh" ? localeCookie : platformDefaults.locale;
  const initialTheme: Theme = themeCookie === "light" || themeCookie === "dark" ? themeCookie : platformDefaults.theme;

  // A protected page can start streaming before its guard redirects an expired session.
  const canRegisterPwa = headerStore.get("x-vcontrolhub-protected-page") !== "1" || Boolean(session);
  const logo = resolvePlatformLogo(platformDefaults.logo, headerStore.get("host"));
  const brandStyle = logo ? {
    "--platform-logo": `url(${JSON.stringify(logo)})`,
  } as CSSProperties : undefined;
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
            ) : (
              <>
                <PreferenceCacheSession userId={session?.userId ?? null} />
                <SentryProvider />
                <ToastProvider>
                  {canRegisterPwa && <PwaRegister />}
                  {session ? (
                    <Workspace
                      userId={session.userId}
                      username={session.username}
                      gate={gateFromRoles(session.roles, session.permissions, session.currentTeamId)}
                      declaredPermissionsByHref={loadSidebarDeclaredPermissions(navItems.map((item) => item.href))}
                      appName={platformDefaults.name ?? getAppName()}
                      hiddenPages={platformDefaults.hiddenPages}
                      quickServices={loadSidebarServices(session)}
                    >
                      {page}
                    </Workspace>
                  ) : (
                    <div data-app-shell className="flex min-h-dvh min-w-0">
                      <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 overflow-x-clip outline-none">
                        {page}
                      </main>
                    </div>
                  )}
                </ToastProvider>
              </>
            )}
          </I18nProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
