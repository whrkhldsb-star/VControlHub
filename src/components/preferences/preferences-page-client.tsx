"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Card, PageShell, PageHeader } from "@/components/page-shell";
import { FormGrid, InlineLoading, Notice, Switch } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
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

type PreferencesCategorySummaryId =
  | "preferences-default-page"
  | "preferences-dashboard-widgets"
  | "preferences-notifications"
  | "preferences-auto-refresh"
  | "preferences-auto-probe"
  | "preferences-rdp-probe";

export type PreferencesCategorySummary = {
  id: PreferencesCategorySummaryId;
  title: string;
  subtitle: string;
};

/** The cards of the personal tab, in reading order; their ids are addresses (`/settings#preferences-rdp-probe`). */
export const PREFERENCES_CATEGORY_SUMMARIES: PreferencesCategorySummary[] = [
  { id: "preferences-default-page", title: "preferencesPage.category.defaultPage.title", subtitle: "preferencesPage.category.defaultPage.subtitle" },
  { id: "preferences-auto-refresh", title: "preferencesPage.category.autoRefresh.title", subtitle: "preferencesPage.category.autoRefresh.subtitle" },
  { id: "preferences-dashboard-widgets", title: "preferencesPage.category.dashboardWidgets.title", subtitle: "preferencesPage.category.dashboardWidgets.subtitle" },
  { id: "preferences-notifications", title: "preferencesPage.category.notifications.title", subtitle: "preferencesPage.category.notifications.subtitle" },
  { id: "preferences-auto-probe", title: "preferencesPage.category.autoProbe.title", subtitle: "preferencesPage.category.autoProbe.subtitle" },
  { id: "preferences-rdp-probe", title: "preferencesPage.category.rdpProbe.title", subtitle: "preferencesPage.category.rdpProbe.subtitle" },
];

/** A card of the personal tab, titled like every settings section. */
function PreferenceCard({ summaryId, children }: { summaryId: PreferencesCategorySummaryId; children: ReactNode }) {
  const { t } = useI18n();
  const summary = PREFERENCES_CATEGORY_SUMMARIES.find((item) => item.id === summaryId)!;
  return <Card as="section" id={summaryId} padding="lg" title={t(summary.title)} description={t(summary.subtitle)}>{children}</Card>;
}

/** One row of label and switch; rows of a card are divided by hairlines. */
function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
      <label htmlFor={id} className="text-sm text-[var(--text-secondary)]">{label}</label>
      <Switch id={id} label={label} checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

/** How often something is asked: half a card wide, like the default page beside it. */
function IntervalSelect({ label, value, options, disabled, onChange }: {
  label: string; value: number; options: readonly { value: number }[]; disabled?: boolean; onChange: (value: number) => void;
}) {
  const { t } = useI18n();
  return (
    <FormGrid>
      <select aria-label={label} className={UI_INPUT} value={value} disabled={disabled} onChange={(event) => onChange(Number(event.target.value))}>
        {options.map((option) => <option key={option.value} value={option.value}>{getRefreshIntervalLabel(option.value, t)}</option>)}
      </select>
    </FormGrid>
  );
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

      <div id="personal-preferences" className="grid min-w-0 gap-5 xl:grid-cols-2">
        <PreferenceCard summaryId="preferences-default-page">
          <FormGrid>
            <select aria-label={t("preferencesPage.category.defaultPage.title")} className={UI_INPUT} value={prefs.defaultPage}
              onChange={(event) => save({ defaultPage: event.target.value as DefaultPageOption })}>
              {allowedDefaultPageOptions.map((value) => <option key={value} value={value}>{pageLabel(t, value)}</option>)}
            </select>
          </FormGrid>
        </PreferenceCard>

        <PreferenceCard summaryId="preferences-auto-refresh">
          <div className="space-y-3">
            <IntervalSelect label={t("preferencesPage.category.autoRefresh.title")} value={prefs.autoRefreshInterval} options={REFRESH_INTERVAL_OPTIONS}
              onChange={(value) => save({ autoRefreshInterval: value })} />
            <p className="text-xs leading-5 text-[var(--text-muted)]">{t("preferencesPage.hint.autoRefresh")}</p>
          </div>
        </PreferenceCard>

        <PreferenceCard summaryId="preferences-dashboard-widgets">
          <div className="divide-y divide-[var(--border-subtle)]">
            {(Object.keys(WIDGET_KEYS) as DashboardWidgetId[]).map((value) => (
              <Toggle key={value} label={widgetLabel(t, value)} checked={prefs.dashboardWidgets.includes(value)} onChange={() => toggleWidget(value)} />
            ))}
          </div>
        </PreferenceCard>

        <PreferenceCard summaryId="preferences-notifications">
          <div className="divide-y divide-[var(--border-subtle)]">
            <Toggle label={t("preferencesPage.toggle.notifications")} checked={prefs.notificationsEnabled} onChange={(v) => save({ notificationsEnabled: v })} />
            <Toggle label={t("preferencesPage.toggle.notificationSound")} checked={prefs.notificationSound} onChange={(v) => save({ notificationSound: v })} />
          </div>
        </PreferenceCard>

        <PreferenceCard summaryId="preferences-auto-probe">
          <div className="space-y-3">
            <Toggle label={t("preferencesPage.toggle.autoProbe")} checked={prefs.autoProbeEnabled} onChange={(v) => save({ autoProbeEnabled: v })} />
            <IntervalSelect label={t("preferencesPage.category.autoProbe.title")} value={prefs.autoProbeIntervalSec} options={AUTO_PROBE_INTERVAL_OPTIONS}
              disabled={!prefs.autoProbeEnabled} onChange={(value) => save({ autoProbeIntervalSec: value })} />
            <p className="text-xs leading-5 text-[var(--text-muted)]">{t("preferencesPage.hint.autoProbe")}</p>
          </div>
        </PreferenceCard>

        <PreferenceCard summaryId="preferences-rdp-probe">
          <div className="space-y-3">
            <Toggle label={t("preferencesPage.toggle.rdpProbe")} checked={prefs.rdpAutoProbe} onChange={(v) => save({ rdpAutoProbe: v })} />
            <p className="text-xs leading-5 text-[var(--text-muted)]">{t("preferencesPage.hint.rdpProbe")}</p>
          </div>
        </PreferenceCard>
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
