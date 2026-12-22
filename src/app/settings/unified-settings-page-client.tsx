"use client";

import { useState, useEffect, useCallback, useMemo, useRef, useId, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Bell, Database, Globe, HardDrive, Settings, Sparkles, User } from "@/components/icons";
import { IconKey } from "@/components/nav-items";
import { PageHeader } from "@/components/page-shell";
import { Notice, SegmentedTabs, SideNav, SplitPane } from "@/components/ui-primitives";
import type { RuntimeSettingSummaryDto as RuntimeSettingSummary } from "@/lib/settings/runtime-dto";
import type { SettingUpdateMetadata } from "@/lib/settings/service";
import { useI18n } from "@/lib/i18n/use-locale";
import { replaceBrowserUrl } from "@/lib/browser-history";
import { PreferencesSettingsContent, PREFERENCES_CATEGORY_SUMMARIES } from "../preferences/preferences-page-client";
import dynamic from "next/dynamic";
import { PanelLoading } from "@/components/lazy-panel";
import { PublicStatusSettingsLink } from "./public-status-settings-link";
import { useSessionGate } from "@/lib/auth/session-context";
import { AI_POLICY_EDITABLE, DYNAMIC_SECTION_DESCRIPTIONS, EXTRA_SECTION_TITLE_KEYS, TOC_SUBTITLE_KEYS } from "./settings-toc";
import { DEFAULT_PAGE_OPTIONS, type DefaultPageOption } from "@/lib/settings/user-preferences";
import type { ServerPickerOption } from "@/lib/server/option-pages";
import { UI_INPUT } from "@/lib/ui/classes";

const SettingsClient = dynamic(() => import("./settings-client").then(m => m.SettingsClient), { loading: PanelLoading });
const SystemConfigSection = dynamic(() => import("./system-config-section").then(m => m.SystemConfigSection), { loading: PanelLoading });
const ApprovalOverridesSection = dynamic(() => import("./approval-overrides-section").then(m => m.ApprovalOverridesSection), { loading: PanelLoading });

type Props = {
  settings: Record<string, string>;
  runtimeSettings?: RuntimeSettingSummary[];
  settingUpdateMetadata?: Record<string, SettingUpdateMetadata>;
  canManage: boolean;
  /** Built-in `admin` role — required by the config import/export surface. */
  isPlatformAdmin?: boolean;
  /** Platform administrator (global team manager): may manage layered approval policy overrides. */
  canManagePolicyOverrides?: boolean;
  /** The servers the approval-policy preview picks from (platform administrators only). */
  policyPreviewServers?: ServerPickerOption[];
  defaultPageOptions?: readonly DefaultPageOption[];
};

type SettingsTab = "personal" | "platform" | "security" | "notifications" | "operations" | "storage" | "data" | "ai";
/** Platform tabs render SettingsClient sections; the personal tab renders its own panel. */
type PlatformTab = Exclude<SettingsTab, "personal">;
const isPlatformTab = (tab: SettingsTab): tab is PlatformTab => tab !== "personal";
/** Tabs every signed-in user may open. */
const SELF_SERVICE_TABS: SettingsTab[] = ["personal"];

const TAB_SECTION_IDS: Record<PlatformTab, string[]> = {
  platform: ["platform", "dashboard"],
  security: ["password", "securityPolicy"],
  notifications: ["smtp", "telegram", "wechat", "qq", "alerts"],
  operations: ["runtime", "jobs"],
  storage: ["storage", "offsite"],
  data: ["monitoring", "retention"],
  ai: ["aiOps", "ai", "commandApproval"],
};
/** The config export/import panel is rendered after the platform sections. */
const SYSTEM_CONFIG_TAB: PlatformTab = "platform";
/** Layered approval overrides (platform administrators only) follow the AI tab's policy sections. */
const APPROVAL_OVERRIDES_SECTION_ID = "approval-overrides";
const APPROVAL_OVERRIDES_TAB: PlatformTab = "ai";

/**
 * The sections of the personal tab, from the list its menu is built from. Written out by hand they were one
 * short, and the address of the sixth opened the first.
 */
const PERSONAL_SECTION_IDS = PREFERENCES_CATEGORY_SUMMARIES.map((summary) => summary.id).filter((id) => id !== "personal-preferences");

/**
 * A tab's own name as an address (`/settings#notifications`) opens the tab at its first section, as the
 * section names (`#smtp`, `#telegram`, `#alerts`) open theirs.
 */
const TAB_HASH_FIRST_SECTION: Record<string, string> = Object.fromEntries(
  (Object.entries(TAB_SECTION_IDS) as [PlatformTab, string[]][])
    .filter(([, ids]) => ids[0] !== undefined)
    .map(([tab, ids]) => [tab, ids[0]!] as const),
);

/** Real section IDs take precedence over tab aliases when a section and tab share a name (such as `ai`). */
const EXACT_SECTION_IDS = new Set<string>([
  "personal-preferences",
  ...PERSONAL_SECTION_IDS,
  "security",
  "system-config",
  APPROVAL_OVERRIDES_SECTION_ID,
  ...Object.values(TAB_SECTION_IDS).flat(),
]);

/** Map any section hash to its parent tab. */
const SECTION_TO_TAB: Record<string, SettingsTab> = {
  "personal-preferences": "personal",
  ...Object.fromEntries(PERSONAL_SECTION_IDS.map((id) => [id, "personal"] as const)),
  security: "security",
  "system-config": SYSTEM_CONFIG_TAB,
  [APPROVAL_OVERRIDES_SECTION_ID]: APPROVAL_OVERRIDES_TAB,
  ...Object.fromEntries(
    Object.entries(TAB_SECTION_IDS).flatMap(([tab, ids]) =>
      ids.map((id) => [id, tab] as const),
    ),
  ),
  ...Object.fromEntries(Object.keys(TAB_HASH_FIRST_SECTION).map((tab) => [tab, tab as SettingsTab] as const)),
};

const TAB_META: {
  id: SettingsTab;
  icon: ReactNode;
  labelKey: string;
  descKey: string;
}[] = [
  { id: "personal", icon: <User size={18} aria-hidden />, labelKey: "settingsPage.tab.personal", descKey: "settingsPage.tab.personal.desc" },
  { id: "platform", icon: <Globe size={18} aria-hidden />, labelKey: "settingsPage.tab.platform", descKey: "settingsPage.tab.platform.desc" },
  { id: "security", icon: <IconKey />, labelKey: "settingsPage.tab.security", descKey: "settingsPage.tab.security.desc" },
  { id: "notifications", icon: <Bell size={18} aria-hidden />, labelKey: "settingsPage.tab.notifications", descKey: "settingsPage.tab.notifications.desc" },
  { id: "operations", icon: <Settings size={18} aria-hidden />, labelKey: "settingsPage.tab.operations", descKey: "settingsPage.tab.operations.desc" },
  { id: "storage", icon: <HardDrive size={18} aria-hidden />, labelKey: "settingsPage.tab.storage", descKey: "settingsPage.tab.storage.desc" },
  { id: "data", icon: <Database size={18} aria-hidden />, labelKey: "settingsPage.tab.data", descKey: "settingsPage.tab.data.desc" },
  { id: "ai", icon: <Sparkles size={18} aria-hidden />, labelKey: "settingsPage.tab.ai", descKey: "settingsPage.tab.ai.desc" },
];

export function UnifiedSettingsPageClient({
  settings,
  runtimeSettings = [],
  settingUpdateMetadata = {},
  canManage,
  isPlatformAdmin = false,
  canManagePolicyOverrides = false,
  policyPreviewServers,
  defaultPageOptions = DEFAULT_PAGE_OPTIONS,
}: Props) {
  const { t } = useI18n();
  const { permissions } = useSessionGate();
  const editableAiPolicy = permissions.includes("team:manage") && permissions.includes("ai:ops:manage");
  const [selectedTab, setActiveTab] = useState<SettingsTab>("personal");
  const activeTab = canManage || SELF_SERVICE_TABS.includes(selectedTab) ? selectedTab : "personal";
  const [visited, setVisited] = useState<ReadonlySet<PlatformTab>>(() => new Set());
  if (isPlatformTab(activeTab) && !visited.has(activeTab)) setVisited(new Set([...visited, activeTab]));
  const panelId = useId();
  const router = useRouter();
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [pendingSettings, setPendingSettings] = useState(0);
  const [refreshingSettings, startSettingsRefresh] = useTransition();
  const refreshImportedSettings = () => startSettingsRefresh(() => {
    router.refresh();
    setSettingsRevision((revision) => revision + 1);
  });
  const [activeSection, setActiveSection] = useState<string>("preferences-default-page");
  // Set when an address named a section only administrators can open: the page says why it opened the
  // personal tab instead of silently showing something else.
  const [reroutedFrom, setReroutedFrom] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ id: string } | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const cancelNavigation = useCallback(() => {
    setReveal(null);
  }, []);
  const revealSection = useCallback((id: string) => setReveal({ id }), []);
  useEffect(() => {
    if (!reveal || !contentRef.current) return;
    const scroll = () => {
      const element = document.getElementById(reveal.id);
      if (element) element.scrollIntoView?.({ block: "start", behavior: "instant" });
      return !!element;
    };
    if (scroll()) return;
    const observer = new MutationObserver(() => { if (scroll()) observer.disconnect(); });
    observer.observe(contentRef.current, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [reveal]);

  const resolveHash = useCallback((hash: string): { tab: SettingsTab; sectionId: string; rerouted?: boolean } | null => {
    const id = hash.replace(/^#/, "");
    if (!id) return null;
    const tab = SECTION_TO_TAB[id];
    if (!tab) return null;
    if ((!canManage && !SELF_SERVICE_TABS.includes(tab)) || (id === APPROVAL_OVERRIDES_SECTION_ID && !canManagePolicyOverrides)) return { tab: "personal", sectionId: "preferences-default-page", rerouted: true };
    const sectionId = EXACT_SECTION_IDS.has(id) ? id : (TAB_HASH_FIRST_SECTION[id] ?? id);
    return { tab, sectionId };
  }, [canManage, canManagePolicyOverrides]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const applyHash = () => {
      cancelNavigation();
      if (window.location.hash === "#2fa") {
        // Bookmarks and links people keep outside the hub may still point at
        // the second-factor panel this page once had. Second factors belong
        // to the signed-in account, so every role is sent to its own page.
        window.location.replace("/account/security");
        return;
      }
      const resolved = resolveHash(window.location.hash);
      if (resolved) {
        setReroutedFrom(resolved.rerouted ? window.location.hash.replace(/^#/, "") : null);
        setActiveTab(resolved.tab);
        setActiveSection(resolved.sectionId);
        revealSection(resolved.sectionId);
      }
    };

    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => {
      window.removeEventListener("hashchange", applyHash);
      cancelNavigation();
    };
  }, [resolveHash, revealSection, cancelNavigation]);

  const handleTabClick = useCallback((tab: SettingsTab) => {
    cancelNavigation();
    // Choosing for oneself answers the notice about the bookmark that could not be opened.
    setReroutedFrom(null);
    setActiveTab(tab);
    const firstSection =
      tab === "personal" ? "preferences-default-page" : TAB_SECTION_IDS[tab]?.[0] ?? "";
    if (firstSection && typeof window !== "undefined") {
      setActiveSection(firstSection);
      replaceBrowserUrl(`#${firstSection}`);
    }
  }, [cancelNavigation]);

  const handleSectionSelect = useCallback(
    (sectionId: string) => {
      setReroutedFrom(null);
      setActiveSection(sectionId);
      if (typeof window !== "undefined") {
        replaceBrowserUrl(`#${sectionId}`);
      }
      revealSection(sectionId);
    },
    [revealSection],
  );

  const tabs = canManage ? TAB_META : TAB_META.filter((tab) => SELF_SERVICE_TABS.includes(tab.id));
  // One tab is no choice: without the platform tabs the bar was a single selected tab above its own panel.
  const showTabs = tabs.length > 1;

  const activeTabMeta = TAB_META.find((tab) => tab.id === activeTab);

  const systemTab = isPlatformTab(activeTab) ? activeTab : null;
  const visibleSectionIds = systemTab ? TAB_SECTION_IDS[systemTab] : TAB_SECTION_IDS.security;

  const sideItems = useMemo(() => {
    if (activeTab === "personal") {
      return PREFERENCES_CATEGORY_SUMMARIES.filter((s) => s.id !== "personal-preferences").map(
        (s) => ({
          id: s.id,
          label: t(s.title),
          description: t(s.subtitle),
        }),
      );
    }
    const ids = [
      ...TAB_SECTION_IDS[activeTab],
      ...(activeTab === SYSTEM_CONFIG_TAB && canManage ? ["system-config"] : []),
      ...(activeTab === APPROVAL_OVERRIDES_TAB && canManage && canManagePolicyOverrides ? [APPROVAL_OVERRIDES_SECTION_ID] : []),
    ];
    return ids.map((id) => {
      const extraTitleKey = EXTRA_SECTION_TITLE_KEYS[id];
      if (extraTitleKey) {
        const tocKey = TOC_SUBTITLE_KEYS[id];
        return { id, label: t(extraTitleKey), description: tocKey ? t(tocKey) : undefined };
      }
      return {
        id, label: t(`settingsClient.schema.section.${id}.title`),
        description: DYNAMIC_SECTION_DESCRIPTIONS.has(id) ? t(TOC_SUBTITLE_KEYS[id]!) : t(`settingsClient.schema.section.${id}.description`),
      };
    });
  }, [activeTab, canManage, canManagePolicyOverrides, t]);

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow={t("settingsPage.unified.eyebrow")}
        title={t("settingsPage.unified.title")}
        description={t("settingsPage.unified.description")}
      />

      {showTabs ? (
        <div className="min-w-0">
          <SegmentedTabs
            ariaLabel={t("settingsClient.tabsAria")}
            value={activeTab}
            onChange={(id) => handleTabClick(id as SettingsTab)}
            items={tabs.map((tab) => ({
              id: tab.id,
              tabId: `${panelId}-${tab.id}-tab`,
              panelId: `${panelId}-panel`,
              icon: tab.icon,
              label: t(tab.labelKey),
            }))}
          />
          {/* What the open tab holds; the section counts that used to sit on the tabs read as unread counts. */}
          {activeTabMeta ? <p className="mt-2 text-[13px] leading-5 text-[var(--text-muted)]">{t(activeTabMeta.descKey)}</p> : null}
        </div>
      ) : null}

      {reroutedFrom ? (
        <Notice
          tone="info"
          title={t("settingsPage.rerouted.title")}
          onDismiss={() => setReroutedFrom(null)}
          dismissLabel={t("common.close")}
        >
          {t("settingsPage.rerouted.body")}
        </Notice>
      ) : null}

      {/* A tab panel only when there are tabs to name it; otherwise the page's own content. */}
      <div
        id={`${panelId}-panel`}
        ref={contentRef}
        role={showTabs ? "tabpanel" : undefined}
        aria-labelledby={showTabs ? `${panelId}-${activeTab}-tab` : undefined}
        tabIndex={showTabs ? 0 : undefined}
        className="min-w-0"
      >
      <SplitPane
        rail={
          <SideNav
            ariaLabel={t("settingsClient.categoryNav")}
            items={sideItems}
            activeId={activeSection}
            onSelect={handleSectionSelect}
            className="hidden lg:block"
          />
        }
      >
        {/* A phone shows the sections one after another under the tab strip: a third chooser above them only
            repeated the tab and the tab's description. */}
        <select className={`${UI_INPUT} hidden sm:block lg:hidden`} aria-label={t("settingsClient.categoryNav")}
          value={sideItems.some((item) => item.id === activeSection) ? activeSection : sideItems[0]?.id}
          onChange={(event) => handleSectionSelect(event.target.value)}>
          {sideItems.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>

          <div className={activeTab === "personal" ? "space-y-5" : "hidden"}>
            <PreferencesSettingsContent
              showHeader={false}
              wrapInShell={false}
              defaultPageOptions={defaultPageOptions}
            />
          </div>


        {canManage && visited.size > 0 && <div className={systemTab ? "space-y-5" : "hidden"}>
          <fieldset disabled={refreshingSettings} inert={refreshingSettings} className="min-w-0">
          <SettingsClient
            key={settingsRevision}
            onPendingChange={setPendingSettings}
            settings={{ ...settings, [AI_POLICY_EDITABLE]: String(editableAiPolicy) }}
            runtimeSettings={runtimeSettings}
            settingUpdateMetadata={settingUpdateMetadata}
            canManage={canManage}
            showCategoryNav={false}
            reveal={reveal}
            visibleSectionIds={visibleSectionIds}
          />
          </fieldset>
          {/* The status board has its own page; monitoring settings link to it. */}
          {isPlatformAdmin && activeTab === "data" ? <PublicStatusSettingsLink /> : null}
          {visited.has(SYSTEM_CONFIG_TAB) && <div id="system-config" className={activeTab === SYSTEM_CONFIG_TAB ? "scroll-mt-24" : "hidden"}>
            <SystemConfigSection isPlatformAdmin={isPlatformAdmin} onSettingsImported={refreshImportedSettings} pendingSettings={pendingSettings} />
          </div>}
          {canManagePolicyOverrides && visited.has(APPROVAL_OVERRIDES_TAB) && <div hidden={activeTab !== APPROVAL_OVERRIDES_TAB}><ApprovalOverridesSection serverOptions={policyPreviewServers} savedSettings={settings} /></div>}
        </div>}
      </SplitPane>
      </div>
    </div>
  );
}
