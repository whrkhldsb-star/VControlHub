"use client";

/**
 * Sticky top bar of the authenticated shell: where am I (breadcrumb), find
 * anything (search / ⌘K), what needs attention (notifications), and the
 * appearance toggles. It also records visited pages for the command palette
 * and names the browser tab after the current page.
 */
import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { useTeamDirectory } from "@/lib/hooks/use-team-directory";
import { useGateRoute } from "@/lib/auth/use-gate-route";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { recordRecentPage, toggleSidebarCollapsed, useSidebarCollapsed } from "@/lib/ui/shell-preferences";
import { cn } from "@/lib/ui/cn";
import { useModifierKey } from "@/lib/ui/use-modifier-key";
import { OPEN_MOBILE_NAV_EVENT } from "./app-sidebar";
import { ArrowLeft, Globe } from "./icons";
import { LanguageToggle } from "./language-toggle";
import { NotificationBell } from "./notification-bell";
import { ThemeToggle } from "./theme-toggle";
import { BrandTile, IconChevronRight, IconMenu, IconPanelLeft, IconSearch } from "./nav-icons";
import { findNavLocation } from "./nav-items";

/**
 * The active customer's name ("all customers" for an administrator with none chosen). The switcher sits at the
 * top of the sidebar; on a phone (the sidebar is a drawer) or with the rail collapsed it showed nowhere, and every
 * list silently followed a customer the page did not name. It reads the switcher's own directory, so a switch made
 * there is the name shown here at once.
 */
export function useActiveCustomerScope(enabled: boolean): { name: string | null; all: boolean } | null {
  const { data } = useTeamDirectory(enabled);
  if (!data) return null;
  if (!data.currentTeamId) return { name: null, all: true };
  return { name: data.teams.find((team) => team.id === data.currentTeamId)?.name ?? null, all: false };
}

/** `group` marks the navigation group (or the account area), which a narrow bar leaves out. */
type Crumb = { label: string; href?: string; group?: boolean };

/** Pages below a navigation entry that deserve their own crumb. */
const SUB_CRUMBS: Array<[RegExp, string]> = [
  [/^\/files\/search(\/|$)/, "shell.crumb.filesSearch"],
  [/^\/files\/recycle-bin(\/|$)/, "shell.crumb.filesRecycleBin"],
  [/^\/files\/recent-downloads(\/|$)/, "shell.crumb.filesRecentDownloads"],
  [/^\/files\/sync(\/|$)/, "shell.crumb.filesSync"],
  [/^\/files\/webdav(\/|$)/, "shell.crumb.filesWebdav"],
  [/^\/files\/preview(\/|$)/, "shell.crumb.filesPreview"],
  [/^\/servers\/[^/]+\/remote-desktop/, "shell.crumb.remoteDesktop"],
  [/^\/servers\/[^/]+\/services/, "shell.crumb.serverServices"],
  // The last crumb names the browser tab too: "详情 · VControlHub" did not say whose details.
  [/^\/tickets\/[^/]+$/, "shell.crumb.ticketDetail"],
  [/^\/media\/[^/]+$/, "shell.crumb.mediaDetail"],
];

const ACCOUNT_CRUMBS: Record<string, string> = {
  "/account/security": "shell.crumb.accountSecurity",
  "/account/password": "shell.crumb.accountPassword",
};

function useCrumbs(pathname: string): Crumb[] {
  const { t } = useI18n();
  const label = (key: string, fallback: string) => labelOr(t, key, fallback);
  if (ACCOUNT_CRUMBS[pathname]) {
    // Account pages sit in the account menu, so the crumb names the menu as the sidebar shows it.
    return [{ label: t("shell.user.menu"), group: true }, { label: t(ACCOUNT_CRUMBS[pathname]) }];
  }
  if (pathname === "/offline") return [{ label: t("shell.crumb.offline") }];
  const location = findNavLocation(pathname);
  if (!location) return [];
  const crumbs: Crumb[] = [
    { label: label(location.group.labelKey, location.group.fallbackLabel), group: true },
    { label: label(location.item.labelKey, location.item.fallbackLabel), href: location.item.href },
  ];
  const sub = SUB_CRUMBS.find(([pattern]) => pattern.test(pathname));
  if (sub) crumbs.push({ label: t(sub[1]) });
  return crumbs;
}

export function AppTopbar({ appName }: { appName: string }) {
  const pathname = usePathname() ?? "/";
  const { t } = useI18n();
  const collapsed = useSidebarCollapsed();
  const modifierKey = useModifierKey();
  const crumbs = useCrumbs(pathname);
  const leaf = crumbs.at(-1)?.label;
  const subPage = crumbs.slice(0, -1).some((crumb) => crumb.href);
  // About fourteen Latin letters fit beside the customer's name on a phone; a Chinese character takes the room of two.
  const longName = [...(leaf ?? "")].reduce((width, letter) => width + (letter > "\u2e7f" ? 2 : 1), 0) > 14;
  const canSeeCustomers = useGateRoute().can("team:read");
  const scope = useActiveCustomerScope(canSeeCustomers);
  const scopeName = scope ? (scope.all ? t("nav.allCustomers") : scope.name) : null;
  const scopeLabel = scopeName ? t("nav.customerCompactTitle", { name: scopeName }) : "";

  useEffect(() => {
    const location = findNavLocation(pathname);
    if (location) recordRecentPage(location.item.href);
  }, [pathname]);

  useEffect(() => {
    document.title = leaf ? `${leaf} · ${appName}` : appName;
  }, [leaf, appName]);

  const openSearch = () => window.dispatchEvent(new Event("vcontrolhub:open-global-search"));

  return (
    <header
      data-topbar
      className="sticky top-0 z-30 flex h-[var(--topbar-height)] min-w-0 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--topbar-bg)] px-3 backdrop-blur-md sm:px-4 lg:px-5"
    >
      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event(OPEN_MOBILE_NAV_EVENT))}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] lg:hidden"
        aria-label={t("nav.openMenu")}
        aria-controls="mobile-app-navigation"
      >
        <IconMenu size={18} />
      </button>
      <Link
        href="/dashboard"
        aria-label={t("shell.nav.home")}
        // A phone has room for the page's name or the brand, and its bottom bar leads to the dashboard as well.
        className="shrink-0 rounded-lg max-sm:hidden lg:hidden"
      >
        <BrandTile size={28} />
      </Link>
      <button
        type="button"
        onClick={toggleSidebarCollapsed}
        className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] lg:flex"
        aria-label={t(collapsed ? "shell.sidebar.expand" : "shell.sidebar.collapse")}
        title={`${t(collapsed ? "shell.sidebar.expand" : "shell.sidebar.collapse")}  [`}
        aria-keyshortcuts="["
        aria-pressed={collapsed}
      >
        <IconPanelLeft size={17} />
      </button>
      <span aria-hidden="true" className="hidden h-4 w-px bg-[var(--border)] lg:block" />

      <nav aria-label={t("shell.breadcrumb")} className="min-w-0 flex-1">
        <ol className="flex min-w-0 items-center gap-1 text-[13.5px]">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            // Three names need a laptop's width: a tablet leaves the group out before each is cut to a letter. A phone
            // has room for one, so the parent page of a sub-page is an arrow back up to it there.
            const groupHidden = crumbs.length > 2 ? "max-lg:hidden" : "max-sm:hidden";
            const parent = Boolean(crumb.href) && !last;
            const belowParent = Boolean(crumbs[index - 1]?.href);
            return (
              <li key={`${index}-${crumb.label}`} className={cn("flex min-w-0 items-center gap-1", crumb.group && !last && groupHidden, last ? "max-w-full shrink-0 max-sm:shrink" : "shrink-[2]", parent && "max-sm:shrink-0")}>
                {index > 0 ? <IconChevronRight size={13} className={cn("shrink-0 text-[var(--text-disabled)]", crumbs[index - 1]?.group && groupHidden, belowParent && "max-sm:hidden")} /> : null}
                {crumb.href && !last ? (
                  <Link href={crumb.href} className="truncate text-[var(--text-muted)] transition hover:text-[var(--text-primary)] max-sm:-ml-1 max-sm:flex max-sm:size-9 max-sm:items-center max-sm:justify-center">
                    <ArrowLeft size={17} aria-hidden className="sm:hidden" />
                    <span className="max-sm:sr-only">{crumb.label}</span>
                  </Link>
                ) : (
                  <span
                    aria-current={last ? "page" : undefined}
                    className={cn("truncate", last ? "font-medium text-[var(--text-primary)]" : "text-[var(--text-muted)]")}
                  >
                    {crumb.label}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </nav>

      {scopeName ? (
        // Shown where the sidebar's customer switcher is out of sight: on a phone, and beside a collapsed rail.
        // It opens the switcher: the drawer on a phone, the expanded sidebar on a wide screen.
        <button
          type="button"
          data-testid="topbar-customer-scope"
          onClick={() => {
            if (window.matchMedia?.("(min-width: 1024px)").matches) toggleSidebarCollapsed();
            else window.dispatchEvent(new Event(OPEN_MOBILE_NAV_EVENT));
          }}
          aria-label={scopeLabel}
          title={scopeLabel}
          className={cn(
            "h-8 max-w-[5.75rem] shrink-0 items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] sm:max-w-[12rem]",
            collapsed ? "flex" : "flex lg:hidden",
          )}
        >
          <Globe size={13} aria-hidden className="shrink-0 text-[var(--text-muted)]" />
          {/* On a phone a sub-page needs the room for its own name beside the way back, a long name takes it, and the
              narrowest phones have none for any page's: the globe alone stands for the customer there. */}
          <span className={cn("min-w-0 truncate max-[359px]:hidden", (subPage || longName) && "max-sm:hidden")}>{scopeName}</span>
        </button>
      ) : null}

      <button
        type="button"
        onClick={openSearch}
        aria-label={t("search.dialog")}
        aria-keyshortcuts="Control+K Meta+K"
        className="hidden h-8 w-64 shrink-0 items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 text-left text-[13px] text-[var(--text-muted)] shadow-[var(--shadow-xs)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-secondary)] md:flex xl:w-72"
      >
        <IconSearch size={15} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t("shell.search.trigger")}</span>
        <span className="ui-kbd">{modifierKey === "⌘" ? "⌘K" : "Ctrl K"}</span>
      </button>
      <button
        type="button"
        onClick={openSearch}
        aria-label={t("shell.search.open")}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] md:hidden"
      >
        <IconSearch size={18} />
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        <NotificationBell />
        <ThemeToggle compact />
        <span className="max-sm:hidden"><LanguageToggle compact /></span>
      </div>
    </header>
  );
}
