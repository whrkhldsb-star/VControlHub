"use client";

import { ActionButton } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { formatDateTime } from "@/lib/datetime/format";
import { UI_INPUT } from "@/lib/ui/classes";
/**
 * `SourcesPanel` — the"应用源" tab body. Renders the preset picker
 * + new-source form, then lists every configured app source with
 * per-row enable / sync-now / delete actions.
 *
 * Owns the
 * preset + new-source form state (only consumed inside this panel).
 * Receives the parent's `actions` (sync / toggle / add) and the
 * `sources` list. Renders only when the user is on the sources tab,
 * so it could be lazy-loaded; kept synchronous for now because
 * the form is heavily exercised and we want zero chunk-fetch latency
 * on the tab switch.
 */

import { useState } from "react";
import { EmptyState } from "@/components/page-shell";
import { useI18n } from "@/lib/i18n/use-locale";

import type { AppSource } from "./quick-services-shared";
import { IconBlocks, IconGlobe, IconLink } from "@/components/nav-icons";
import { Badge, Chip } from "@/components/ui-primitives";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

type SourcesPanelActions = {
  doSync: (sourceId?: string) => void;
  doToggleSource: (sourceId: string, nextEnabled: boolean) => void;
  doAddSource: (input: { name: string; displayName: string; url: string; type:"json" |"github" |"linuxserver" }) => Promise<boolean>;
  syncing: string | null;
};

function sourceTypeLabel(t: (k: string, vars?: Record<string, string | number>) => string, type: string) {
  if (type === "linuxserver") return t("quickServicesPage.sources.type.linuxserver");
  if (type === "github") return t("quickServicesPage.sources.type.github");
  if (type === "json") return t("quickServicesPage.sources.type.json");
  return type;
}

function getSourcePresets(t: (k: string, vars?: Record<string, string | number>) => string) {
  return [
  {
    key:"linuxserver",
    badge:"LinuxServer",
    label:"LinuxServer.io",
    type:"linuxserver" as const,
    url:"https://api.linuxserver.io/api/v1/images?include_config=true&include_deprecated=false",
    description: t("quickServicesPage.sources.linuxserverDesc"),
  },
  {
    key:"custom",
    badge:"Custom",
    label: t("quickServicesPage.sources.customLabel"),
    type:"json" as const,
    url:"",
    description: t("quickServicesPage.sources.customDesc"),
  },
  ];
}

type SourcePresetKey ="linuxserver" |"custom";

type SourcesPanelProps = {
  draft: ReturnType<typeof useSourceDraft>;
  sources: AppSource[];
  actions: SourcesPanelActions;
  onRequestDeleteSource: (source: AppSource) => void;
};

export function useSourceDraft() {
  const [sourcePreset, setSourcePreset] = useState<SourcePresetKey | null>(null);
  const [newSourceName, setNewSourceName] = useState("");
  const [newSourceDisplayName, setNewSourceDisplayName] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [newSourceType, setNewSourceType] = useState<"json" |"github" |"linuxserver">("json");
  return { sourcePreset, setSourcePreset, newSourceName, setNewSourceName, newSourceDisplayName, setNewSourceDisplayName, newSourceUrl, setNewSourceUrl, newSourceType, setNewSourceType };
}

export function SourcesPanel({ sources, actions, onRequestDeleteSource, draft }: SourcesPanelProps) {
  const { t, locale } = useI18n();
  const { sourcePreset, setSourcePreset, newSourceName, setNewSourceName, newSourceDisplayName, setNewSourceDisplayName, newSourceUrl, setNewSourceUrl, newSourceType, setNewSourceType } = draft;

  const applySourcePreset = (key: SourcePresetKey) => {
    const preset = getSourcePresets(t).find((item) => item.key === key);
    if (!preset) return;
    setSourcePreset(key);
    setNewSourceType(preset.type);
    setNewSourceDisplayName(preset.label);
    setNewSourceName(preset.label.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,""));
    setNewSourceUrl(preset.url);
  };

  const { run, busyKey } = useAsyncAction();
  const doAddSource = async () => {
    const ok = await actions.doAddSource({
      name: newSourceName,
      displayName: newSourceDisplayName,
      url: newSourceUrl,
      type: newSourceType,
    });
    // Only clear the form after a successful add (hook returns false on validation/network error).
    if (ok) {
      clearIfUnchanged(setNewSourceName, newSourceName, "");
      clearIfUnchanged(setNewSourceDisplayName, newSourceDisplayName, "");
      clearIfUnchanged(setNewSourceUrl, newSourceUrl, "");
      setSourcePreset(null);
    }
  };

  return (
    <div className="space-y-4">
      <div data-tile className="p-4 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-xs text-[var(--text-muted)]">{t("quickServicesPage.sources.header")}</p>
            <p className="mt-1 text-sm text-[var(--text-muted)]">{t("quickServicesPage.sources.headerDesc")}</p>
          </div>
          <Badge>{t("quickServicesPage.sources.tapToFill")}</Badge>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {getSourcePresets(t).map((preset) => {
            const active = sourcePreset === preset.key;
            return (
              <button
                key={preset.key}
                type="button"
                data-tile=""
                aria-pressed={active}
                onClick={() => applySourcePreset(preset.key as SourcePresetKey)}
                className="p-3 text-left text-[var(--text-secondary)] transition"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="ui-eyebrow">{preset.badge}</span>
                  <Badge tone={active ? "accent" : "neutral"}>{preset.type}</Badge>
                </div>
                <h4 className="ui-title-group mt-2">{preset.label}</h4>
                <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">{preset.description}</p>
              </button>
            );
          })}
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <label className="space-y-1">
            <span className="text-xs text-[var(--text-muted)]">{t("quickServicesPage.sources.name")}</span>
            <input
              value={newSourceName}
              onChange={(e) => setNewSourceName(e.target.value)}
              className={UI_INPUT}
              placeholder="linuxserver"
            />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-[var(--text-muted)]">{t("quickServicesPage.sources.displayName")}</span>
            <input
              value={newSourceDisplayName}
              onChange={(e) => setNewSourceDisplayName(e.target.value)}
              className={UI_INPUT}
              placeholder="LinuxServer.io"
            />
          </label>
          <label className="space-y-1 md:col-span-2">
            <span className="text-xs text-[var(--text-muted)]">{t("quickServicesPage.sources.url")}</span>
            <input
              value={newSourceUrl}
              onChange={(e) => setNewSourceUrl(e.target.value)}
              className={UI_INPUT}
              placeholder="https://..."
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex gap-2">
            {(["linuxserver","github","json"] as const).map((type) => (
              <Chip
                key={type}
                selected={newSourceType === type}
                onClick={() => setNewSourceType(type)}
              >
                {sourceTypeLabel(t, type)}
              </Chip>
            ))}
          </div>
          <ActionButton size="sm" type="button" disabled={busyKey !== null} onClick={() => run("add", doAddSource, { fallback: t("qsActions.addSourceFailed") })}>
            {t("quickServicesPage.sources.add")}
          </ActionButton>
        </div>
      </div>
      <div className="flex items-center justify-between">
        <p className="text-xs text-[var(--text-muted)]">{t("quickServicesPage.sources.manageDesc")}</p>
        <ActionButton size="sm" type="button" onClick={() => actions.doSync()} disabled={actions.syncing !== null || !sources.some(source => source.enabled)}>
          {actions.syncing ==="all" ? t("quickServicesPage.sources.syncing") : t("quickServicesPage.sources.syncAll")}
        </ActionButton>
      </div>
      {sources.length === 0 && (
        <EmptyState icon={<IconLink />} variant="boxed">
          {t("quickServicesPage.sources.empty")}
        </EmptyState>
      )}
      {sources.map((src) => (
        <div key={src.id} data-card className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[var(--surface-subtle)] text-[var(--text-secondary)]" aria-hidden>
                {src.type === "linuxserver" ? <IconBlocks size={18} /> : src.type === "github" ? <IconLink size={18} /> : <IconGlobe size={18} />}
              </span>
              <div>
                <h3 className="ui-title-group">{src.displayName}</h3>
                <p className="text-xs text-[var(--text-muted)] mt-0.5">{src.url}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <StatusBadge tone={src.enabled ? "success" : "neutral"} size="sm">
                {src.enabled ? t("quickServicesPage.sources.status.enabled") : t("quickServicesPage.sources.status.disabled")}
              </StatusBadge>
              {src.lastSyncStatus === "partial" ? (
                <StatusBadge tone="warning" size="sm">{t("costPage.billing.status.partial")}</StatusBadge>
              ) : src.lastSyncStatus && (
                <StatusBadge tone={src.lastSyncStatus === "success" ? "success" : "danger"} size="sm">
                  {src.lastSyncStatus ==="success" ? t("quickServicesPage.sources.status.syncSuccess") : t("quickServicesPage.sources.status.syncFailed")}
                </StatusBadge>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
            <span>{t("quickServicesPage.sources.type") + t("common.colon") + sourceTypeLabel(t, src.type)}</span>
            <span>{t("quickServicesPage.sources.syncCount") + t("common.colon") + String(src.syncCount)}</span>
            {src.lastSyncAt && <span>{t("quickServicesPage.sources.lastSyncAt") + t("common.colon") + formatDateTime(src.lastSyncAt, locale)}</span>}
          </div>
          {src.lastSyncError && (
            <div className="rounded bg-[var(--danger-bg)] px-2 py-1 text-xs leading-5 text-[var(--danger)]">{src.lastSyncError}</div>
          )}
          <div className="flex items-center gap-2 pt-1">
            <ActionButton size="sm" variant="secondary"
              onClick={() => actions.doSync(src.id)}
              disabled={actions.syncing !== null || !src.enabled}>
              {actions.syncing === src.id ? t("quickServicesPage.sources.syncing") : t("quickServicesPage.sources.syncNow")}
            </ActionButton>
            <ActionButton
              size="sm"
              variant={src.enabled ? "warning" : "success"}
              onClick={() => actions.doToggleSource(src.id, !src.enabled)}
            >
              {src.enabled ? t("quickServicesPage.sources.disable") : t("quickServicesPage.sources.enable")}
            </ActionButton>
            <ActionButton size="sm" variant="danger"
              onClick={() => onRequestDeleteSource(src)} className="!ml-auto"
            >
              {t("common.delete")}
            </ActionButton>
          </div>
        </div>
      ))}
    </div>
  );
}
