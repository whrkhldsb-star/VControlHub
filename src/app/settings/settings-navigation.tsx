import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  type SyntheticEvent,
} from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { SETTINGS_SCHEMA } from "./field-schema";
import { TOC_SUBTITLE_KEYS } from "./settings-toc";
import { ActionButton } from "@/components/action-button";
import { IconChevronRight } from "@/components/nav-icons";

export function useSettingsNavigation(showCategoryNav: boolean, reveal?: { id: string } | null) {
  // Initial section open/closed map from schema (defaultOpen).
  const [openSections, setOpenSections] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(SETTINGS_SCHEMA.map((s) => [s.id, s.defaultOpen])),
  );
  const [lastReveal, setLastReveal] = useState<typeof reveal>();
  if (reveal !== lastReveal) {
    setLastReveal(reveal);
    if (reveal && SETTINGS_SCHEMA.some(s => s.id === reveal.id)) {
      setOpenSections(prev => ({ ...prev, [reveal.id]: true }));
    }
  }

  const handleToggle = useCallback(
    (id: string) => (event: SyntheticEvent<HTMLDetailsElement>) => {
      const isOpen = (event.currentTarget as HTMLDetailsElement)?.open ?? false;
      setOpenSections((prev) => ({ ...prev, [id]: isOpen }));
    },
    [],
  );

  const expandAll = useCallback(() => {
    setOpenSections(Object.fromEntries(SETTINGS_SCHEMA.map((s) => [s.id, true])));
  }, []);
  const collapseAll = useCallback(() => {
    setOpenSections(Object.fromEntries(SETTINGS_SCHEMA.map((s) => [s.id, false])));
  }, []);

  // Apply URL hash (e.g. /settings#runtime) on mount and react to the
  // unified-settings category nav: open the section and scroll into view.
  useEffect(() => {
    if (typeof window === "undefined") return;

    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    const openAndScrollToSection = (rawHashOrId: string) => {
      clearTimeout(scrollTimer);
      const id = rawHashOrId.replace(/^#/, "");
      if (!id || !SETTINGS_SCHEMA.some((s) => s.id === id)) return;
      setOpenSections((prev) => ({ ...prev, [id]: true }));
      // The unified page owns scrolling when it supplies the category rail.
      if (!showCategoryNav) return;
      // Defer scroll so <details> has time to expand.
      scrollTimer = setTimeout(() => {
        const el = document.getElementById(id);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 50);
    };

    const handleHashChange = () => openAndScrollToSection(window.location.hash);
    const handleSectionNavigate = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (id) openAndScrollToSection(id);
    };

    if (showCategoryNav) {
      handleHashChange();
      window.addEventListener("hashchange", handleHashChange);
    }
    window.addEventListener(
      "vcontrolhub:settings-open-section",
      handleSectionNavigate,
    );
    window.addEventListener(
      "vcontrolhub:settings-expand-all",
      expandAll,
    );
    window.addEventListener(
      "vcontrolhub:settings-collapse-all",
      collapseAll,
    );
    return () => {
      clearTimeout(scrollTimer);
      window.removeEventListener("hashchange", handleHashChange);
      window.removeEventListener(
        "vcontrolhub:settings-open-section",
        handleSectionNavigate,
      );
      window.removeEventListener(
        "vcontrolhub:settings-expand-all",
        expandAll,
      );
      window.removeEventListener(
        "vcontrolhub:settings-collapse-all",
        collapseAll,
      );
    };
  }, [showCategoryNav, expandAll, collapseAll]);

  return { openSections, setOpenSections, handleToggle, expandAll, collapseAll };
}

export function SettingsCategoryNav({ expandAll, collapseAll, setOpenSections }: ReturnType<typeof useSettingsNavigation>) {
  const { t } = useI18n();
  const tocItems = useMemo(() =>
    SETTINGS_SCHEMA.map((s) => {
      const subtitleKey = TOC_SUBTITLE_KEYS[s.id];
      return {
        id: s.id,
        icon: s.icon,
        title: s.id === "smtp" ? t("settingsClient.toc.smtp.titleShort") : t(s.titleKey),
        subtitle: subtitleKey ? t(subtitleKey) : t("settingsClient.toc.fieldsCount", { count: s.fields.length }),
      };
    }),
  [t]);
  return (
    <nav
      aria-label={t("settingsClient.categoryNav")}
      className="p-4 space-y-3"
      data-card
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="ui-title-section">
            {t("settingsClient.categoryTitle")}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            {t("settingsClient.categoryDescription")}
          </p>
        </div>
        <div className="flex gap-2">
          <ActionButton size="sm" variant="secondary"
            onClick={expandAll}>
            {t("settingsClient.expandAll")}
          </ActionButton>
          <ActionButton size="sm" variant="secondary"
            onClick={collapseAll}>
            {t("settingsClient.collapseAll")}
          </ActionButton>
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        {tocItems.map((item) => (
          <a
            key={item.id}
            href={`#${item.id}`}
            data-tile=""
            onClick={() =>
              setOpenSections((prev) => ({ ...prev, [item.id]: true }))
            }
            className="group flex items-center gap-2 px-3 py-2 text-xs transition"
          >
            <item.icon size={16} className="shrink-0 text-[var(--text-muted)]" />
            <span className="flex-1 min-w-0">
              <span className="block font-semibold text-[var(--text-primary)] truncate">
                {item.title}
              </span>
              <span className="block text-xs text-[var(--text-muted)] truncate">
                {item.subtitle}
              </span>
            </span>
            <IconChevronRight
              size={14}
              className="shrink-0 text-[var(--accent)] opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100"
            />
          </a>
        ))}
      </div>
    </nav>
  );
}
