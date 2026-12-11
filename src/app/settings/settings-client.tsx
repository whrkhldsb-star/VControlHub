"use client";

/**
 * SettingsClient — orchestration shell for the unified settings page.
 *
 * R31 split: everything below moved out to siblings:
 *   - settings-fields.tsx        → FieldRenderer + Input/Select/Switch/TextArea
 *   - settings-field-risk.tsx    → FieldRiskBadge + FieldRollbackButton
 *   - settings-save-confirm.tsx  → PendingChange / SaveButtonWithDiff /
 *                                  HighRiskConfirmModal / getPendingChanges /
 *                                  renderDiffValue
 *   - settings-section.tsx       → SchemaDrivenSection + CollapsibleSection +
 *                                  AuditSummary + metadata helpers
 *
 * This file is now the glue: persistent settings state, schema-driven
 * <SchemaDrivenSection> mapping, save flow with high-risk confirmation,
 * URL-hash deep linking, and the TR-014 M02 high-risk blur warning Set.
 *
 * Backwards-compat re-exports below keep existing test imports green:
 *   - import { FieldRiskBadge, FieldRollbackButton } from "@/app/settings/settings-client"
 */
import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  type SyntheticEvent,
} from "react";
import { useRouter } from "next/navigation";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { RuntimeSettingSummaryDto as RuntimeSettingSummary } from "@/lib/runtime-settings/dto";
import type { SettingUpdateMetadata } from "@/lib/settings/service";
import { isSensitiveKey, MASKED_VALUE } from "@/lib/settings/field-predicates";

import {
  SETTINGS_SCHEMA,
  getSectionSaveKeys,
  type FieldDef,
  type SectionDef,
} from "./field-schema";
import {
  HighRiskConfirmModal,
  getPendingChanges,
  type PendingChange,
} from "./settings-save-confirm";
import {
  SchemaDrivenSection,
  latestSectionMetadata,
} from "./settings-section";
import { TOC_SUBTITLE_KEYS } from "./settings-toc";
import { getErrorMessage } from "@/lib/http/error-message";
import { isScopeSwitchReleasing, registerActiveWork } from "@/lib/forms/active-work-guard";
import { NAVIGATION_REQUEST_EVENT, type NavigationRequestDetail } from "@/lib/forms/navigation-request";
import { ActionButton } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { IconChevronRight, IconShield } from "@/components/nav-icons";
import { ChannelTestPanel, TurnstileProbe, turnstileProbeRequired } from "./settings-section-extras";

const TURNSTILE_KEYS = new Set(["security.turnstileSiteKey", "security.turnstileSecretKey"]);

// Re-export so test files importing from `settings-client` keep working.
export { FieldRiskBadge, FieldRollbackButton } from "./settings-field-risk";
export type { PendingChange } from "./settings-save-confirm";

type Props = {
  settings: Record<string, string>;
  runtimeSettings?: RuntimeSettingSummary[];
  settingUpdateMetadata?: Record<string, SettingUpdateMetadata>;
  canManage: boolean;
  twoFactorEnabled?: boolean;
  showCategoryNav?: boolean;
  /** When set, only sections whose id is in this array are rendered. */
  visibleSectionIds?: string[];
  reveal?: { id: string } | null;
};

export function SettingsClient({
  settings: initialSettings,
  runtimeSettings = [],
  settingUpdateMetadata = {},
  canManage,
  twoFactorEnabled = false,
  showCategoryNav = true,
  visibleSectionIds,
  reveal,
}: Props) {
  const { t } = useI18n();
  const router = useRouter();
  // Schema now holds i18n keys directly — rendering components call t()
  // to resolve them. No bridge layer needed.
  const schema = SETTINGS_SCHEMA;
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
  const [settings, setSettings] = useState(initialSettings);
  // Baseline for pending-diff / high-risk blur. Props alone stay frozen for the
  // SPA lifetime after the first paint; without a local baseline update, a
  // successful save still looks dirty and re-triggers high-risk confirm.
  const [baselineSettings, setBaselineSettings] = useState(initialSettings);
  const [pendingNavigationHref, setPendingNavigationHref] = useState<string | null>(null);
  const pendingChanges = useMemo(
    () => getPendingChanges(SETTINGS_SCHEMA, settings, baselineSettings),
    [settings, baselineSettings],
  );
  const hasPendingChanges = pendingChanges.length > 0;
  // Unsaved sections are work a customer switch would throw away: the switcher counts them before it asks.
  useEffect(() => {
    if (!hasPendingChanges) return;
    return registerActiveWork("dirtyForm", 1);
  }, [hasPendingChanges]);
  // FE-4: warn when leaving with unsaved section edits (browser tab close / hard nav).
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      // A confirmed customer switch already asked about these edits.
      if (pendingChanges.length === 0 || isScopeSwitchReleasing()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [pendingChanges]);

  useEffect(() => {
    if (pendingChanges.length === 0) return;
    const interceptInternalNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!target || target.target === "_blank" || target.hasAttribute("download")) return;
      // Cross-customer notification links own their own scope-switch confirmation dialog.
      if (target.hasAttribute("data-scope-switch-link")) return;
      const destination = new URL(target.href, window.location.href);
      if (destination.origin !== window.location.origin) return;
      const current = new URL(window.location.href);
      if (destination.pathname === current.pathname && destination.search === current.search) return;
      event.preventDefault();
      setPendingNavigationHref(`${destination.pathname}${destination.search}${destination.hash}`);
    };
    document.addEventListener("click", interceptInternalNavigation, true);
    return () => document.removeEventListener("click", interceptInternalNavigation, true);
  }, [pendingChanges]);

  useEffect(() => {
    if (pendingChanges.length === 0) return;
    const interceptRequest = (event: Event) => {
      event.preventDefault();
      setPendingNavigationHref((event as CustomEvent<NavigationRequestDetail>).detail.href);
    };
    window.addEventListener(NAVIGATION_REQUEST_EVENT, interceptRequest);
    return () => window.removeEventListener(NAVIGATION_REQUEST_EVENT, interceptRequest);
  }, [pendingChanges]);

  const { addToast } = useToast();
  // Which section is being saved: its button says so, and the others wait.
  const [savingSectionId, setSavingSectionId] = useState<string | null>(null);
  // What the last save of a section was refused for. It is shown in that section, by its Save button and
  // under the fields that are wrong: one notice above the whole list was off screen for every section but
  // the first, and pressing Save there changed nothing the user could see.
  const [failure, setFailure] = useState<{
    sectionId: string;
    /** The server's sentence; absent when the fields were refused before anything was sent. */
    message?: string;
    fields: Record<string, string>;
  } | null>(null);
  // TR-014 M01b: second-confirm modal state for saving high-risk fields
  const [highRiskConfirm, setHighRiskConfirm] = useState<{
    changes: PendingChange[];
    execute: () => void;
  } | null>(null);
  // TR-014 M01b: per-section diff-pill expanded state
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  // TR-014 M02: when the user blurs a high-risk field with an unsaved
  // change, show an inline warning under that field until either the
  // value is reverted or the section is saved.
  const [blurredHighRiskKeys, setBlurredHighRiskKeys] = useState<Set<string>>(
    () => new Set(),
  );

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
  // The Turnstile widget's token for the site key being saved: a new or changed pair of keys is saved only with
  // one (the server verifies it with the secret). A token is used up by a save attempt; the widget then renews.
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileProbeRound, setTurnstileProbeRound] = useState(0);
  const needsTurnstileProbe = turnstileProbeRequired(settings, baselineSettings);

  // TR-014 M02: track which high-risk fields the user has blurred with
  // a pending edit. Only fires when level==='high' and the value
  // diverges from the initial snapshot.
  const handleHighRiskBlur = useCallback(
    (field: FieldDef, currentValue: string) => {
      if (field.riskLevel !== "high") return;
      const initialValue = baselineSettings[field.key] ?? "";
      if (currentValue === initialValue) return;
      setBlurredHighRiskKeys((prev) => {
        if (prev.has(field.key)) return prev;
        const next = new Set(prev);
        next.add(field.key);
        return next;
      });
    },
    [baselineSettings],
  );

  // TR-014 M02: clear the warning as soon as the user types again — they
  // may be reverting or starting a new edit; re-warn on the next blur.
  const clearHighRiskBlur = useCallback((field: FieldDef) => {
    setBlurredHighRiskKeys((prev) => {
      if (!prev.has(field.key)) return prev;
      const next = new Set(prev);
      next.delete(field.key);
      return next;
    });
  }, []);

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
    const handleExpandAll = () => {
      setOpenSections(
        Object.fromEntries(SETTINGS_SCHEMA.map((s) => [s.id, true])),
      );
    };
    const handleCollapseAll = () => {
      setOpenSections(
        Object.fromEntries(SETTINGS_SCHEMA.map((s) => [s.id, false])),
      );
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
      handleExpandAll,
    );
    window.addEventListener(
      "vcontrolhub:settings-collapse-all",
      handleCollapseAll,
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
        handleExpandAll,
      );
      window.removeEventListener(
        "vcontrolhub:settings-collapse-all",
        handleCollapseAll,
      );
    };
  }, [showCategoryNav]);

  const updateField = (key: string, value: string) => {
    setSettings((prev) => ({ ...prev, [key]: value }));
    // A token proves the keys it was issued for; edited keys need a new one.
    if (TURNSTILE_KEYS.has(key)) setTurnstileToken(null);
    // An edited field is no longer marked; the section's notice goes with its last mark.
    setFailure((prev) => {
      if (!prev || !(key in prev.fields)) return prev;
      const { [key]: _corrected, ...fields } = prev.fields;
      return Object.keys(fields).length > 0 || prev.message ? { ...prev, fields } : null;
    });
  };
  const runtimeSummaryByKey = useMemo(
    () => new Map(runtimeSettings.map((item) => [item.key, item])),
    [runtimeSettings],
  );

  const handleSave = useCallback(
    async (section: SectionDef) => {
      const sectionKeys = getSectionSaveKeys(section).filter((key) => !key.startsWith("runtime.") || settings[key] !== undefined);
      const keys = sectionKeys.filter((key) => (settings[key] ?? "") !== (baselineSettings[key] ?? ""));
      const invalid: Record<string, string> = {};
      for (const key of sectionKeys) {
        const field = section.fields.find((f) => f.key === key);
        const refused = field?.validate?.(settings[key] ?? "", settings);
        if (field && refused) invalid[key] = t(refused.key, { ...refused.params, label: t(field.labelKey) });
      }
      if (Object.keys(invalid).length > 0) {
        setFailure({ sectionId: section.id, fields: invalid });
        return;
      }
      if (keys.length === 0) return;
      // Turnstile on with keys never seen to work would refuse every sign-in: the check comes first.
      const probeToken = keys.some((key) => TURNSTILE_KEYS.has(key)) && turnstileProbeRequired(settings, baselineSettings)
        ? turnstileToken
        : undefined;
      if (probeToken === null) {
        setFailure({ sectionId: section.id, message: t("settingsClient.turnstileProbe.required"), fields: {} });
        return;
      }
      // TR-014 M01b: if any pending change in this section is high-risk,
      // show the confirm modal before performing the save.
      const pendingForSection = getPendingChanges(
        [section],
        settings,
        baselineSettings,
      );
      const highChanges = pendingForSection.filter(
        (c) => c.riskLevel === "high",
      );
      const performSave = async () => {
        setSavingSectionId(section.id);
        setFailure(null);
        try {
          const payload: Record<string, string> = {};
          for (const k of keys) {
            payload[k] = settings[k] ?? "";
          }
          if (Object.keys(payload).length > 0) {
            try {
              await csrfFetch("/api/settings", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(probeToken ? { ...payload, turnstileProbeToken: probeToken } : payload),
              });
            } finally {
              // Cloudflare accepts a token once: whatever the answer, the next save needs a new check.
              if (probeToken) {
                setTurnstileToken(null);
                setTurnstileProbeRound((round) => round + 1);
              }
            }
            // The effective-value panel and "last changed by" come from the
            // server render: refresh it (form state is client state and stays).
            router.refresh();
          }
          // Advance the dirty baseline so pending badges / high-risk confirm
          // and blur warnings no longer treat the just-saved values as edits.
          // A saved secret is shown masked from now on, like after a reload:
          // non-empty becomes the "***" sentinel, a cleared one stays empty.
          const saved = Object.fromEntries(
            Object.entries(payload).map(([k, v]) => [k, isSensitiveKey(k) && v !== "" ? MASKED_VALUE : v]),
          );
          setBaselineSettings((prev) => ({ ...prev, ...saved }));
          setSettings((prev) => {
            const next = { ...prev };
            for (const [k, v] of Object.entries(saved)) {
              // Only a secret still holding what was sent; later edits stay.
              if (isSensitiveKey(k) && prev[k] === payload[k]) next[k] = v;
            }
            return next;
          });
          setBlurredHighRiskKeys((prev) => {
            if (prev.size === 0) return prev;
            const next = new Set(prev);
            for (const k of keys) next.delete(k);
            return next;
          });
          // A toast stays in view wherever the section is; some of these say when the change takes effect,
          // so they are given time to be read.
          addToast(
            "success",
            `${t("settingsClient.savedWithMessage")} — ${section.saveMessageKey ? t(section.saveMessageKey) : t("settingsClient.saveSuccess")}`,
            { duration: 8000 },
          );
        } catch (err) {
          setFailure({ sectionId: section.id, message: getErrorMessage(err, t("settingsClient.saveFailed")), fields: {} });
        } finally {
          setSavingSectionId(null);
        }
      };
      if (highChanges.length > 0) {
        setHighRiskConfirm({
          changes: highChanges,
          execute: () => void performSave(),
        });
        return;
      }
      await performSave();
    },
    [settings, baselineSettings, router, t, addToast, turnstileToken],
  );

  if (!canManage) {
    return (
      <div data-tile className="border-dashed p-12 text-center">
        <IconShield size={28} className="mx-auto mb-3 text-[var(--text-muted)]" />
        <p className="text-sm text-[var(--text-muted)]">
          {t("settingsClient.noPermission")}
        </p>
      </div>
    );
  }

  const visibleSchema = visibleSectionIds
    ? schema.filter((s) => visibleSectionIds.includes(s.id))
    : schema;

  return (
    <div className="space-y-6">
      {/* Quick-jump TOC + expand/collapse all */}
      {showCategoryNav && (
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
      )}

      {visibleSchema.map((section) => (
        <SchemaDrivenSection
          key={section.id}
          section={section}
          open={openSections[section.id] ?? section.defaultOpen}
          onToggle={handleToggle(section.id)}
          settings={settings}
          initialSettings={baselineSettings}
          updateField={updateField}
          runtimeSummaryByKey={runtimeSummaryByKey}
          auditMetadata={latestSectionMetadata(
            getSectionSaveKeys(section),
            settingUpdateMetadata,
          )}
          saving={savingSectionId === section.id}
          saveDisabled={savingSectionId !== null}
          saveError={failure?.sectionId === section.id
            ? failure.message ?? t("settingsClient.fixFieldsFirst", { count: Object.keys(failure.fields).length })
            : null}
          fieldErrors={failure?.sectionId === section.id ? failure.fields : undefined}
          onSave={() => handleSave(section)}
          twoFactorEnabled={twoFactorEnabled}
          diffExpanded={expandedDiffs[section.id] ?? false}
          onToggleDiff={() =>
            setExpandedDiffs((prev) => ({
              ...prev,
              [section.id]: !prev[section.id],
            }))
          }
          blurredHighRiskKeys={blurredHighRiskKeys}
          onHighRiskBlur={handleHighRiskBlur}
          onHighRiskChange={clearHighRiskBlur}
          extra={section.testChannel
            ? <ChannelTestPanel channel={section.testChannel} settings={settings} />
            : needsTurnstileProbe && section.fields.some((field) => TURNSTILE_KEYS.has(field.key))
              ? <TurnstileProbe key={turnstileProbeRound} siteKey={(settings["security.turnstileSiteKey"] ?? "").trim()} token={turnstileToken} onToken={setTurnstileToken} />
              : null}
        />
      ))}
      {highRiskConfirm && (
        <HighRiskConfirmModal
          changes={highRiskConfirm.changes}
          onCancel={() => setHighRiskConfirm(null)}
          onConfirm={async () => {
            const exec = highRiskConfirm.execute;
            setHighRiskConfirm(null);
            await exec();
          }}
        />
      )}
      <ConfirmDialog
        open={pendingNavigationHref !== null}
        title={t("settingsClient.unsavedLeaveTitle")}
        description={t("settingsClient.unsavedLeaveDescription", { count: pendingChanges.length })}
        cancelLabel={t("settingsClient.stayOnPage")}
        confirmLabel={t("settingsClient.discardAndLeave")}
        onCancel={() => setPendingNavigationHref(null)}
        onConfirm={() => {
          const href = pendingNavigationHref;
          setPendingNavigationHref(null);
          if (href) router.push(href);
        }}
        closeOnBackdrop={false}
      />
    </div>
  );
}
