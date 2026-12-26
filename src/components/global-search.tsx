"use client";

import { useEffect, useState, useRef, useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { requestNavigation } from "@/lib/forms/navigation-request";
import { navItems } from "./nav-items";
import { useNavigationVisibility } from "./navigation-visibility";
import { useI18n } from "@/lib/i18n/use-locale";
import { useSwitchLocale } from "@/lib/i18n/use-switch-locale";
import { type Permission } from "@/lib/auth/rbac";
import { filterByHrefPermissions } from "@/lib/auth/filter-by-href-permissions";
import { useGateRoute } from "@/lib/auth/use-gate-route";
import { ModalShell } from "@/components/modal-shell";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { isImeComposition, isInsideKeyOwner } from "@/lib/ui/keyboard";
import { useOptionalTheme } from "@/lib/theme/use-theme";
import { toggleSidebarCollapsed, useRecentPages } from "@/lib/ui/shell-preferences";
import { cn } from "@/lib/ui/cn";
import { X } from "./icons";
import { IconHistory, IconKeyboard, IconLanguages, IconMoon, IconPanelLeft, IconSearch, IconSun } from "./nav-icons";
import { IconButton } from "./ui-primitives";
import { ActionButton } from "./action-button";
import { OPEN_SHORTCUTS_EVENT } from "./user-menu";
import { OPEN_MOBILE_NAV_EVENT } from "./app-sidebar";
import { localizeSearchItems, REMOTE_CATEGORY_KEYS, type LocalSearchItem, type SearchItem } from "./global-search-catalog";

const navigationIcons = new Map(navItems.map((item) => [item.href, item.icon]));
function searchIcon(href: string) {
  const pathname = href.split(/[?#]/)[0] ?? "/";
  return navigationIcons.get(pathname) ?? navigationIcons.get(`/${pathname.split("/")[1]}`) ?? <IconSearch size={17} />;
}


type DynamicSearchResponse = {
  results?: SearchItem[];
};

type PaletteEntry =
  | { kind: "link"; key: string; label: string; detail: string; description?: string; icon: ReactNode; item: SearchItem }
  | { kind: "action"; key: string; label: string; detail: string; description?: string; icon: ReactNode; run: () => void; keywords: string[] };

type PaletteSection = { id: string; title: string; entries: PaletteEntry[] };

const drawerQuery = "(width < 1024px)";
function subscribeDrawerLayout(onChange: () => void) {
  const media = window.matchMedia?.(drawerQuery);
  media?.addEventListener("change", onChange);
  return () => media?.removeEventListener("change", onChange);
}

function openDrawer() {
  window.dispatchEvent(new Event(OPEN_MOBILE_NAV_EVENT));
}

function matchRank(entry: PaletteEntry, query: string) {
  const label = entry.label.toLowerCase();
  if (label === query) return 0;
  if (label.startsWith(query)) return 1;
  if (label.includes(query)) return 2;
  const keywords = entry.kind === "action" ? entry.keywords : entry.item.keywords;
  if (keywords?.some(word => word.toLowerCase().includes(query))) return 3;
  if (entry.description?.toLowerCase().includes(query) || entry.detail.toLowerCase().includes(query)) return 4;
  return Infinity;
}

type SearchProps = {
  externalOpenSignal?: number;
  declaredPermissionsByHref?: Record<string, readonly Permission[]>;
};

function useGlobalSearch({ externalOpenSignal = 0, declaredPermissionsByHref = {} }: SearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const router = useRouter();
  const { locale, t } = useI18n();
  const setLocale = useSwitchLocale();
  const { theme, toggleTheme } = useOptionalTheme();
  const recentHrefs = useRecentPages();
  const drawerLayout = useSyncExternalStore(subscribeDrawerLayout, () => window.matchMedia?.(drawerQuery).matches ?? false, () => false);
  const { can, canAny } = useGateRoute();
  const { shown } = useNavigationVisibility();
  // Servers, playbooks and services the server finds, once two letters are typed and the typing pauses.
  const remoteQuery = query.trim();
  const remoteSearch = useApiResource<SearchItem[]>({
    key: open && remoteQuery.length >= 2 ? remoteQuery : null,
    fetcher: async (signal) => {
      const data = await api.get<DynamicSearchResponse>(`/api/search?q=${encodeURIComponent(remoteQuery)}&limit=6`, { signal });
      return Array.isArray(data.results) ? data.results : [];
    },
    debounceMs: 180,
    errorFallback: t("common.status.failed"),
  });
  const remoteItems = remoteSearch.data;
  const searchError = remoteSearch.error;
  const searchItems = useMemo(() => {
    const routeVisible = filterByHrefPermissions(
      localizeSearchItems(locale),
      declaredPermissionsByHref,
      canAny,
    );
    return routeVisible.filter(
      (item) => shown(item) && (!item.requiredPermission || can(item.requiredPermission)),
    );
  }, [locale, declaredPermissionsByHref, can, canAny, shown]);

  const closeSearch = useCallback(() => {
    setOpen(false);
    setQuery("");
    const returnTarget = returnFocusRef.current;
    returnFocusRef.current = null;
    setTimeout(() => returnTarget?.focus(), 0);
  }, []);

  const openSearch = useCallback(() => {
    const activeElement = document.activeElement;
    returnFocusRef.current = activeElement instanceof HTMLElement ? activeElement : null;
    setOpen(true);
  }, []);

  const navigate = useCallback(
    (item: SearchItem) => {
      setOpen(false);
      setQuery("");
      returnFocusRef.current = null;
      requestNavigation(item.href, (href) => router.push(href));
    },
    [router],
  );

  const groups = useMemo<PaletteSection[]>(() => {
    const normalized = query.trim().toLowerCase();
    const toLink = (item: SearchItem, prefix: string): PaletteEntry => ({
      kind: "link",
      key: `${prefix}:${item.id ?? item.href}:${item.label}`,
      label: item.label,
      detail: item.category,
      description: item.description,
      icon: searchIcon(item.href),
      item,
    });
    const actionCategory = t("search.category.action") === "search.category.action" ? "Action" : t("search.category.action");
    const actions: PaletteEntry[] = [
      { kind: "action", key: "action:theme", label: t("shell.action.toggleTheme"), detail: actionCategory, icon: theme === "dark" ? <IconSun size={17} /> : <IconMoon size={17} />, run: toggleTheme, keywords: ["theme", "dark", "light", "主题", "深色", "浅色"] },
      { kind: "action", key: "action:language", label: t("shell.action.toggleLanguage"), detail: actionCategory, icon: <IconLanguages size={17} />, run: () => setLocale(locale === "zh" ? "en" : "zh"), keywords: ["language", "english", "中文", "语言"] },
      { kind: "action", key: "action:sidebar", label: t(drawerLayout ? "nav.openMenu" : "shell.action.toggleSidebar"), detail: actionCategory, icon: <IconPanelLeft size={17} />, run: drawerLayout ? openDrawer : toggleSidebarCollapsed, keywords: ["sidebar", "侧边栏", "导航"] },
      { kind: "action", key: "action:shortcuts", label: t("shell.action.shortcuts"), detail: actionCategory, icon: <IconKeyboard size={17} />, run: () => window.dispatchEvent(new Event(OPEN_SHORTCUTS_EVENT)), keywords: ["keyboard", "shortcut", "快捷键", "键盘"] },
    ];
    if (!normalized) {
      const recent = recentHrefs
        .map((href) => searchItems.find((item) => item.href === href))
        .filter((item): item is LocalSearchItem => Boolean(item))
        .map((item) => ({ ...toLink(item, "recent"), icon: <IconHistory size={17} /> }));
      return [
        { id: "recent", title: t("shell.palette.recent"), entries: recent },
        { id: "actions", title: t("shell.palette.actions"), entries: actions },
        { id: "pages", title: t("shell.palette.pages"), entries: searchItems.map((item) => toLink(item, "page")) },
      ].filter((section) => section.entries.length > 0);
    }
    // Enter follows display order, so a named action must also beat a page description.
    const matches = [...searchItems.map(item => toLink(item, "page")), ...actions]
      .map(entry => ({ entry, rank: matchRank(entry, normalized) }))
      .filter(match => Number.isFinite(match.rank))
      .sort((a, b) => a.rank - b.rank)
      .map(match => match.entry);
    const remoteCategory = (code: string) => {
      const key = REMOTE_CATEGORY_KEYS[code];
      return key ? t(key) : code;
    };
    const remote = (remoteItems ?? []).filter(shown).map((item) => toLink({ ...item, category: remoteCategory(item.category) }, "remote"));
    return [
      { id: "matches", title: t("search.pagesAndActions"), entries: matches },
      { id: "resources", title: t("shell.palette.resources"), entries: remote },
    ].filter((section) => section.entries.length > 0);
  }, [query, searchItems, recentHrefs, remoteItems, shown, t, theme, toggleTheme, setLocale, locale, drawerLayout]);

  const { sections, flat } = useMemo(() => {
    const flat: PaletteEntry[] = [];
    const sections: Array<PaletteSection & { offset: number }> = [];
    for (const group of groups) {
      sections.push({ ...group, offset: flat.length });
      flat.push(...group.entries);
    }
    return { sections, flat };
  }, [groups]);

  const activate = useCallback((entry: PaletteEntry | undefined) => {
    if (!entry) return;
    if (entry.kind === "link") {
      navigate(entry.item);
      return;
    }
    closeSearch();
    entry.run();
  }, [navigate, closeSearch]);

  useEffect(() => {
    if (externalOpenSignal > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the button outside opens it
      openSearch();
    }
  }, [externalOpenSignal, openSearch]);

  useEffect(() => {
    window.addEventListener("vcontrolhub:open-global-search", openSearch);
    return () => window.removeEventListener("vcontrolhub:open-global-search", openSearch);
  }, [openSearch]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        // In a shell Ctrl+K cuts the rest of the line, an editor starts a chord with it and a remote desktop passes it to
        // the remote machine: the palette opened on top of all three and swallowed the key (see KEY_OWNER_SELECTOR).
        if (!open && isInsideKeyOwner(e.target)) return;
        e.preventDefault();
        if (open) {
          closeSearch();
        } else {
          openSearch();
        }
      }
      if (e.key === "Escape" && open) {
        closeSearch();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeSearch, open, openSearch]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new search starts at the first result
    if (open) setSelectedIndex(0);
  }, [open]);

  useEffect(() => {
    if (open) document.getElementById(`global-search-result-${selectedIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, selectedIndex]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new search starts at the first result
    setSelectedIndex(0);
  }, [query]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isImeComposition(e)) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      // When the list is empty, length-1 is -1; keep selection at 0 so aria-activedescendant stays valid.
      setSelectedIndex((i) => (flat.length === 0 ? 0 : Math.min(i + 1, flat.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && flat[selectedIndex]) {
      e.preventDefault();
      activate(flat[selectedIndex]);
    }
  };

  return {
    open, query, setQuery, selectedIndex, setSelectedIndex, inputRef, t, searchError, closeSearch,
    sections, flat, activate, handleKeyDown,
  };
}

export function GlobalSearch(props: SearchProps) {
  const {
    open, query, setQuery, selectedIndex, setSelectedIndex, inputRef, t, searchError, closeSearch,
    sections, flat, activate, handleKeyDown,
  } = useGlobalSearch(props);

  return (
    <ModalShell
      open={open}
      onClose={closeSearch}
      label={t("search.dialog")}
      overlayClassName="fixed inset-0 z-[var(--z-popover)] flex items-start justify-center bg-[var(--overlay)] p-3 pt-[min(14dvh,6rem)] backdrop-blur-[2px]"
      panelClassName="flex max-h-[min(36rem,calc(86dvh-1rem))] w-full max-w-[40rem] flex-col overflow-hidden border border-[var(--border)] bg-[var(--modal-bg)] shadow-[var(--shadow-lg)]"
      initialFocusRef={inputRef}
    >
      <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] px-4">
        <IconSearch size={17} className="shrink-0 text-[var(--text-muted)]" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={t("search.input-label")}
          aria-expanded={flat.length > 0}
          aria-controls="global-search-results"
          aria-activedescendant={flat[selectedIndex] ? `global-search-result-${selectedIndex}` : undefined}
          aria-autocomplete="list"
          value={query}
          // What the search takes at most: a pasted error message is looked for by its beginning.
          maxLength={80}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t("search.placeholder")}
          className="min-w-0 flex-1 bg-transparent py-3.5 text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
        <IconButton label={t("common.close")} onClick={closeSearch} className="h-8 w-8"><X size={16} aria-hidden /></IconButton>
      </div>
      {searchError && <p role="alert" className="shrink-0 break-words px-4 py-2 text-sm text-[var(--danger)]">{searchError}</p>}
      {flat.length === 0 && (
        <div role="status" className="flex flex-col items-center gap-2 px-4 py-8 text-center">
          <p className="text-sm font-medium text-[var(--text-secondary)]">{t("search.no-results")}</p>
          <p className="max-w-sm text-xs leading-5 text-[var(--text-muted)]">
            {query.trim().length < 2 ? t("search.noResultsShortHint") : t("search.noResultsHint")}
          </p>
          {query ? (
            <ActionButton
              size="sm"
              variant="secondary"
              className="mt-1"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              {t("search.showAllPages")}
            </ActionButton>
          ) : null}
        </div>
      )}
      <ul id="global-search-results" role="listbox" hidden={flat.length === 0} className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {sections.map((section) => (
          <li key={section.id} role="presentation" className="pb-1">
            <div aria-hidden="true" className="px-2.5 pb-1 pt-2 text-[11px] font-medium text-[var(--text-muted)]">
              {section.title}
            </div>
            <ul role="presentation">
              {section.entries.map((entry, position) => {
                const index = section.offset + position;
                const selected = index === selectedIndex;
                return (
                  <li key={entry.key} role="presentation">
                    <button
                      type="button"
                      id={`global-search-result-${index}`}
                      role="option"
                      aria-selected={selected}
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseMove={() => { if (!selected) setSelectedIndex(index); }}
                      onClick={() => activate(entry)}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left text-sm transition-colors",
                        selected ? "bg-[var(--accent-soft)] text-[var(--text-primary)]" : "text-[var(--text-secondary)]",
                      )}
                    >
                      <span
                        className={cn(
                          "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border [&>svg]:h-4 [&>svg]:w-4",
                          selected ? "border-[var(--accent-border)] bg-[var(--accent-bg)] text-[var(--accent)]" : "border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-muted)]",
                        )}
                        aria-hidden="true"
                      >
                        {entry.icon}
                      </span>
                      {entry.description ? (
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate font-medium">{entry.label}</span>
                          <span className="truncate text-xs text-[var(--text-muted)]">{entry.description}</span>
                        </span>
                      ) : (
                        <>
                          <span className="min-w-0 flex-1 truncate font-medium">{entry.label}</span>
                          <span className="max-w-[35%] shrink-0 truncate text-xs text-[var(--text-muted)]">{entry.detail}</span>
                        </>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>
      <div aria-hidden="true" className="flex shrink-0 items-center gap-4 border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-2 text-[11px] text-[var(--text-muted)] any-pointer-coarse:hidden">
        <span className="flex items-center gap-1"><span className="ui-kbd">↑</span><span className="ui-kbd">↓</span>{t("shell.palette.navigate")}</span>
        <span className="flex items-center gap-1"><span className="ui-kbd">↵</span>{t("shell.palette.open")}</span>
        <span className="flex items-center gap-1"><span className="ui-kbd">Esc</span>{t("shell.palette.dismiss")}</span>
      </div>
    </ModalShell>
  );
}
