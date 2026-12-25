"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PageShell, PageHeader } from "@/components/page-shell";
import { Chip, InlineLoading, Notice, Switch } from "@/components/ui-primitives";
import { Bell, Home, LayoutDashboard, Radio, RefreshCw, User } from "@/components/icons";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { preferencesStorageKey } from "@/lib/preferences/cache-scope";
import { getRefreshIntervalLabel, REFRESH_INTERVAL_OPTIONS } from "@/lib/preferences/refresh-interval";
import { AUTO_PROBE_INTERVAL_OPTIONS } from "@/lib/settings/preference-intervals";
import { useI18n } from "@/lib/i18n/use-locale";
import { DEFAULT_PAGE_OPTIONS, defaultUserPreferences, normalizeUserPreferencesForAllowedDefaultPages, type DashboardWidgetId, type DefaultPageOption, type UserPreferences } from "@/lib/settings/user-preferences";
import {
  readUserPreferencesCache,
  writeUserPreferencesCache,
} from "@/lib/preferences/browser-cache";

type Preferences = UserPreferences;

const defaultPrefs: Preferences = defaultUserPreferences;

const PAGE_KEYS: Record<DefaultPageOption, string> = {
  "/": "preferencesPage.page.dashboard",
  "/servers": "preferencesPage.page.servers",
  "/files": "preferencesPage.page.files",
  "/docker": "preferencesPage.page.docker",
  "/monitoring": "preferencesPage.page.monitoring",
  "/downloads": "preferencesPage.page.downloads",
  "/ai": "preferencesPage.page.ai",
};

const WIDGET_KEYS: Record<DashboardWidgetId, string> = {
  "server-status": "preferencesPage.widget.serverStatus",
  "quick-links": "preferencesPage.widget.quickLinks",
  analytics: "preferencesPage.widget.analytics",
  "audit-log": "preferencesPage.widget.auditLog",
};

function pageLabel(t: (key: string, vars?: Record<string, string | number>) => string, value: DefaultPageOption): string {
  return t(PAGE_KEYS[value] ?? "preferencesPage.page.dashboard");
}

function widgetLabel(t: (key: string, vars?: Record<string, string | number>) => string, value: DashboardWidgetId): string {
  return t(WIDGET_KEYS[value] ?? "preferencesPage.widget.serverStatus");
}


/** Section card — extracted to module top to avoid re-creation on every render */
function Section({
  summaryId,
  children,
}: {
  summaryId: Exclude<PreferencesCategorySummaryId, "personal-preferences">;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const summary = PREFERENCES_CATEGORY_SUMMARIES.find((item) => item.id === summaryId);
  const title = summary ? t(summary.title) : summaryId;
  const subtitle = summary ? t(summary.subtitle) : "";
  return (
    <section id={summaryId} className="scroll-mt-28 border-b border-[var(--border)] pb-6">
      <div className="space-y-4 py-3">
        <div className="flex flex-col gap-1 border-b border-[var(--border-subtle)] pb-3">
          <h2 className="ui-title-section flex flex-wrap items-center gap-2">
            {summary?.icon && <span aria-hidden>{summary.icon}</span>}
            <span>{title}</span>
          </h2>
          {subtitle && <p className="text-xs leading-5 text-[var(--text-muted)]">{subtitle}</p>}
        </div>
        <div className="space-y-3">{children}</div>
      </div>
    </section>
  );
}

type PreferencesCategorySummaryId =
  | "personal-preferences"
  | "preferences-default-page"
  | "preferences-dashboard-widgets"
  | "preferences-notifications"
  | "preferences-auto-refresh"
  | "preferences-auto-probe"
  | "preferences-rdp-probe";

export type PreferencesCategorySummary = {
  id: PreferencesCategorySummaryId;
  icon: ReactNode;
  title: string;
  subtitle: string;
};

export const PREFERENCES_CATEGORY_SUMMARIES: PreferencesCategorySummary[] = [
  {
    id: "personal-preferences",
    icon: <User size={18} />,
    title: "preferencesPage.category.personal.title",
    subtitle: "preferencesPage.category.personal.subtitle",
  },
  {
    id: "preferences-default-page",
    icon: <Home size={18} />,
    title: "preferencesPage.category.defaultPage.title",
    subtitle: "preferencesPage.category.defaultPage.subtitle",
  },
  {
    id: "preferences-dashboard-widgets",
    icon: <LayoutDashboard size={18} />,
    title: "preferencesPage.category.dashboardWidgets.title",
    subtitle: "preferencesPage.category.dashboardWidgets.subtitle",
  },
  {
    id: "preferences-notifications",
    icon: <Bell size={18} />,
    title: "preferencesPage.category.notifications.title",
    subtitle: "preferencesPage.category.notifications.subtitle",
  },
  {
    id: "preferences-auto-refresh",
    icon: <RefreshCw size={18} />,
    title: "preferencesPage.category.autoRefresh.title",
    subtitle: "preferencesPage.category.autoRefresh.subtitle",
  },
  {
    id: "preferences-auto-probe",
    icon: <Radio size={18} />,
    title: "preferencesPage.category.autoProbe.title",
    subtitle: "preferencesPage.category.autoProbe.subtitle",
  },
  {
    id: "preferences-rdp-probe",
    icon: <Radio size={18} />,
    title: "preferencesPage.category.rdpProbe.title",
    subtitle: "preferencesPage.category.rdpProbe.subtitle",
  },
];

/** Toggle switch — extracted to module top to avoid re-creation on every render */
function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  const sanitizedId = `preference-toggle-${hashLabel(label)}`;
  return (
    <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] py-3 last:border-0">
      <span id={`${sanitizedId}-label`} className="text-sm text-[var(--text-secondary)]">
        {label}
      </span>
      <Switch
        id={sanitizedId}
        label={label}
        checked={checked}
        onCheckedChange={onChange}
      />
    </div>
  );
}

function hashLabel(label: string): string {
  // FNV-1a 32-bit — 稳定、轻量、零依赖。足够给 label → id 散列用。
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // 转无符号 + 8 位 hex
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function PreferencesSettingsContent({
  showHeader = true,
  wrapInShell = true,
  defaultPageOptions = DEFAULT_PAGE_OPTIONS,
}: {
  showHeader?: boolean;
  wrapInShell?: boolean;
  /** Already filtered from the signed-in user's permissions by the server. */
  defaultPageOptions?: readonly DefaultPageOption[];
}) {
  const { t } = useI18n();
  // Each choice saves at once and says so by toast: a notice at the top of the list was out of sight for
  // every section further down, and pushed the list down while it showed.
  const { addToast } = useToast();
  const [prefs, setPrefs] = useState<Preferences>(defaultPrefs);
  const [lastSavedPrefs, setLastSavedPrefs] = useState<Preferences>(() => defaultPrefs);
  // Why the saved preferences could not be read; a refused save is said by toast.
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const activeLoadRequestIdRef = useRef(0);
  const latestSaveRequestIdRef = useRef(0);
  const savingRef = useRef(false);
  const pendingSavePrefsRef = useRef<Partial<Preferences> | null>(null);
  const allowedDefaultPageOptions = useMemo<readonly DefaultPageOption[]>(
    () => defaultPageOptions.includes("/") ? defaultPageOptions : ["/"],
    [defaultPageOptions],
  );
  const normalizePrefs = useCallback(
    (value: unknown) =>
      normalizeUserPreferencesForAllowedDefaultPages(value, allowedDefaultPageOptions),
    [allowedDefaultPageOptions],
  );


  useEffect(() => {
    if (savingRef.current) return;
    const storedPrefs = readUserPreferencesCache();
    if (storedPrefs) {
      // Local cache must be applied immediately after hydration so preference buttons do not flash defaults.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPrefs(storedPrefs);
      setLastSavedPrefs(storedPrefs);
      setLoading(false);
    }
    const loadRequestId = activeLoadRequestIdRef.current + 1;
    const cacheKey = preferencesStorageKey();
    activeLoadRequestIdRef.current = loadRequestId;
    const timer = window.setTimeout(() => {
      api.get<Partial<Preferences> & { error?: string }>("/api/preferences")
        .then((data) => {
          if (loadRequestId !== activeLoadRequestIdRef.current || preferencesStorageKey() !== cacheKey) {
            return;
          }
          if (!data.error) {
            const nextPrefs = normalizePrefs({ ...defaultPrefs, ...data });
            setPrefs(nextPrefs);
            setLastSavedPrefs(nextPrefs);
            writeUserPreferencesCache(nextPrefs, { notify: false });
            setError("");
          } else {
            setError(typeof data.error === "string" ? data.error : t("preferencesPage.error.load"));
          }
        })
        .catch((err) => {
          if (loadRequestId !== activeLoadRequestIdRef.current) {
            return;
          }
          setError(getErrorMessage(err, t("preferencesPage.error.load")));
        })
        .finally(() => {
          if (loadRequestId !== activeLoadRequestIdRef.current) {
            return;
          }
          setLoading(false);
        });
    }, 0);
    return () => {
      activeLoadRequestIdRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [normalizePrefs, t, loadAttempt]);

  const save = async (patch: Partial<Preferences>) => {
    const cacheKey = preferencesStorageKey();
    const normalizedPrefs = normalizePrefs({ ...prefs, ...patch });
    latestSaveRequestIdRef.current += 1;
    activeLoadRequestIdRef.current += 1;
    setLoading(false);
    setPrefs(normalizedPrefs);
    // Coalesce: if a PUT is in flight, keep the latest optimistic prefs and re-PUT after it finishes.
    if (savingRef.current) {
      pendingSavePrefsRef.current = { ...pendingSavePrefsRef.current, ...patch };
      return;
    }
    savingRef.current = true;
    let payload = patch;
    // What the server holds, advanced by every PUT that succeeds: a later
    // queued PUT that fails rolls back to this, not to the state before
    // the earlier PUTs that were accepted.
    let confirmed = lastSavedPrefs;
    try {
      while (true) {
        const requestIdAtSend = latestSaveRequestIdRef.current;
        const savedPrefs = await api.put<Partial<Preferences>>("/api/preferences", payload);
        if (preferencesStorageKey() !== cacheKey) {
          pendingSavePrefsRef.current = null;
          return;
        }
        confirmed = normalizePrefs({ ...confirmed, ...payload, ...savedPrefs });
        setLastSavedPrefs(confirmed);
        // Only apply response if nothing newer was queued/optimistic.
        if (requestIdAtSend === latestSaveRequestIdRef.current) {
          const nextPrefs = confirmed;
          setPrefs(nextPrefs);
          writeUserPreferencesCache(nextPrefs);
          // The answer holds every preference: a failed first read no longer applies.
          setError("");
          addToast("success", t("preferencesPage.status.saved"), 2500);
        }
        const pending = pendingSavePrefsRef.current;
        pendingSavePrefsRef.current = null;
        if (pending && latestSaveRequestIdRef.current > requestIdAtSend) {
          payload = pending;
          continue;
        }
        break;
      }
    } catch (err) {
      if (preferencesStorageKey() !== cacheKey) {
        pendingSavePrefsRef.current = null;
        return;
      }
      // Prefer current last-saved; if a newer optimistic exists, keep UI but report error.
      setPrefs(confirmed);
      writeUserPreferencesCache(confirmed, { notify: false });
      addToast("error", getErrorMessage(err, t("preferencesPage.error.save")));
      pendingSavePrefsRef.current = null;
    } finally {
      savingRef.current = false;
      // Race: a save may have been requested after finally-bound check — flush once more.
      const leftover = pendingSavePrefsRef.current;
      if (leftover) {
        pendingSavePrefsRef.current = null;
        void save(leftover);
      }
    }
  };

  const toggleWidget = (widget: DashboardWidgetId) => {
    const current = prefs.dashboardWidgets;
    const next = current.includes(widget)
      ? current.filter((w) => w !== widget)
      : [...current, widget];
    save({ dashboardWidgets: next });
  };

  const content = (
    <>
      {showHeader && <PageHeader eyebrow={t("preferencesPage.eyebrow")} title={t("preferencesPage.title")} description={t("preferencesPage.desc")} />}
      {error ? (
        <Notice
          tone="danger"
          compact
          className="mb-4"
          action={{ label: t("common.retry"), onClick: () => { setError(""); setLoadAttempt((attempt) => attempt + 1); } }}
        >
          {error}
        </Notice>
      ) : null}

      <div id="personal-preferences" className="space-y-4 max-w-2xl scroll-mt-24">
        <Section summaryId="preferences-default-page">
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {allowedDefaultPageOptions.map((value) => (
              <Chip
                key={value}
                selected={prefs.defaultPage === value}
                onClick={() => save({ defaultPage: value })}
              >
                {pageLabel(t, value)}
              </Chip>
            ))}
          </div>
        </Section>

        <Section summaryId="preferences-dashboard-widgets">
          <div className="space-y-2">
            {(Object.keys(WIDGET_KEYS) as DashboardWidgetId[]).map((value) => (
              <Toggle
                key={value}
                label={widgetLabel(t, value)}
                checked={prefs.dashboardWidgets.includes(value)}
                onChange={() => toggleWidget(value)}
              />
            ))}
          </div>
        </Section>

        <Section summaryId="preferences-notifications">
          <Toggle label={t("preferencesPage.toggle.notifications")} checked={prefs.notificationsEnabled} onChange={(v) => save({ notificationsEnabled: v })} />
          <Toggle label={t("preferencesPage.toggle.notificationSound")} checked={prefs.notificationSound} onChange={(v) => save({ notificationSound: v })} />
        </Section>

        <Section summaryId="preferences-auto-refresh">
          <div className="flex flex-wrap gap-2">
            {REFRESH_INTERVAL_OPTIONS.map((opt) => (
              <Chip
                key={opt.value}
                selected={prefs.autoRefreshInterval === opt.value}
                onClick={() => save({ autoRefreshInterval: opt.value })}
              >
                {getRefreshIntervalLabel(opt.value, t)}
              </Chip>
            ))}
          </div>
          <p className="text-xs leading-5 text-[var(--text-muted)]">{t("preferencesPage.hint.autoRefresh")}</p>
        </Section>

        <Section summaryId="preferences-auto-probe">
          <Toggle
            label={t("preferencesPage.toggle.autoProbe")}
            checked={prefs.autoProbeEnabled}
            onChange={(v) => save({ autoProbeEnabled: v })}
          />
          <div className="flex flex-wrap gap-2">
            {AUTO_PROBE_INTERVAL_OPTIONS.map((opt) => (
              <Chip
                key={opt.value}
                selected={prefs.autoProbeIntervalSec === opt.value}
                onClick={() => {
                  if (!prefs.autoProbeEnabled) return;
                  save({ autoProbeIntervalSec: opt.value });
                }}
                disabled={!prefs.autoProbeEnabled}
              >
                {getRefreshIntervalLabel(opt.value, t)}
              </Chip>
            ))}
          </div>
          <p className="text-xs leading-5 text-[var(--text-muted)]">
            {t("preferencesPage.hint.autoProbe")}
          </p>
        </Section>

        <Section summaryId="preferences-rdp-probe">
          <Toggle
            label={t("preferencesPage.toggle.rdpProbe")}
            checked={prefs.rdpAutoProbe}
            onChange={(v) => save({ rdpAutoProbe: v })}
          />
          <p className="text-xs leading-5 text-[var(--text-muted)]">
            {t("preferencesPage.hint.rdpProbe")}
          </p>
        </Section>
      </div>
    </>
  );

  if (loading) {
    const loadingContent = <InlineLoading label={t("preferencesPage.loading")} />;
    return wrapInShell ? <PageShell>{loadingContent}</PageShell> : loadingContent;
  }

  return wrapInShell ? <PageShell>{content}</PageShell> : content;
}

export default function PreferencesPage() {
  return <PreferencesSettingsContent />;
}
