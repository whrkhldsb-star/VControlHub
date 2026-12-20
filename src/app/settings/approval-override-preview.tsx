import { useMemo, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { X } from "@/components/icons";
import { Badge, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import type { OverrideField } from "@/lib/command/approval-policy";
import type { ApprovalPolicyMode, ApprovalPolicySnapshot, MaxAiAutomationMode } from "@/lib/settings/command-policy";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { APPROVAL_FIELDS, approvalLabels, concretePlatformValue, type Scope } from "./approval-override-draft";

type ResolvePreview = {
  policies: ApprovalPolicySnapshot;
  platform: ApprovalPolicySnapshot;
  overridden: boolean;
  degraded: boolean;
  matchedRules: Array<{ id: string; scope: Scope; scopeKey: string; fields: OverrideField[]; serverIds: string[] }>;
  perTarget: Array<{ serverId: string; command: ApprovalPolicyMode; ai: ApprovalPolicyMode; deploy: ApprovalPolicyMode; aiMaxAutomationMode: MaxAiAutomationMode; aiFullAutoAllowCritical: boolean; ruleIds: string[] }>;
  servers: PolicyPreviewServer[];
};

/** A server the preview can be asked about (listed by the settings page for platform administrators). */
export type PolicyPreviewServer = { id: string; name: string; host: string; teamName: string | null; policyTags: string[] };

/** The preview resolves at most this many servers at once (the API's limit). */
const PREVIEW_SERVER_LIMIT = 100;
/** Matches listed under the search field. */
const PREVIEW_MATCH_LIMIT = 20;

/** Servers whose name, address, customer or policy tag contains the query (all words of it). */
export function matchPreviewServers(servers: readonly PolicyPreviewServer[], query: string, exclude: ReadonlySet<string> = new Set()): PolicyPreviewServer[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return servers.filter((server) => {
    if (exclude.has(server.id)) return false;
    const text = [server.name, server.host, server.teamName ?? "", ...server.policyTags].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function ApprovalOverridePreview({ formId, serverOptions, policyRevision, ruleLabel }: {
  policyRevision: string | null;
  formId: string;
  serverOptions: PolicyPreviewServer[];
  /** A matched rule's name and scope as the rule list shows them; null for a rule that has changed since. */
  ruleLabel: (ruleId: string) => string | null;
}) {
  const { t } = useI18n();
  const { optionLabel, ceilingLabel } = approvalLabels(t);
  const [previewQuery, setPreviewQuery] = useState("");
  const [previewSelection, setPreviewSelection] = useState<string[]>([]);
  const [previewRound, setPreviewRound] = useState(0);
  const [needServers, setNeedServers] = useState(false);
  // Keep the selection while the saved policy reloads. An open preview
  // follows that policy and a late response for an older revision is ignored.
  const result = useApiResource<ResolvePreview>({
    key: policyRevision && previewRound ? JSON.stringify([policyRevision, previewSelection, previewRound]) : null,
    fetcher: (signal) => api.post<ResolvePreview>("/api/settings/approval-overrides/resolve", { serverIds: previewSelection }, { signal }),
    errorFallback: t("settingsPage.approvalOverrides.preview.failed"),
  });
  const preview = result.loading || result.error ? null : result.data;
  const previewError = needServers ? t("settingsPage.approvalOverrides.preview.needServers") : result.error;
  const serversById = useMemo(() => new Map(serverOptions.map((server) => [server.id, server])), [serverOptions]);
  const previewMatches = useMemo(
    () => matchPreviewServers(serverOptions, previewQuery, new Set(previewSelection)).slice(0, PREVIEW_MATCH_LIMIT),
    [serverOptions, previewQuery, previewSelection],
  );

  const addPreviewServer = (serverId: string) => {
    setPreviewSelection((current) => (current.includes(serverId) || current.length >= PREVIEW_SERVER_LIMIT ? current : [...current, serverId]));
    setPreviewQuery("");
    setNeedServers(false);
    setPreviewRound(0);
  };

  const removePreviewServer = (serverId: string) => {
    setPreviewRound(0);
    setPreviewSelection((current) => current.filter((id) => id !== serverId));
  };

  const runPreview = () => {
    if (!previewSelection.length) {
      setNeedServers(true);
      return;
    }
    setPreviewRound((round) => round + 1);
  };

  return (
    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
      <h3 className="ui-title-caption">{t("settingsPage.approvalOverrides.preview.title")}</h3>
      <p className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.description")}</p>
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          // Enter in the search field picks the first match; the button runs the preview.
          if (previewQuery.trim() && previewMatches[0]) addPreviewServer(previewMatches[0].id);
          else runPreview();
        }}
      >
        <div className="flex flex-wrap gap-2">
          <input
            type="search"
            className={cn(UI_INPUT, "min-w-0 flex-1")}
            aria-label={t("settingsPage.approvalOverrides.preview.serverSearchAria")}
            aria-controls={`${formId}-preview-matches`}
            placeholder={t("settingsPage.approvalOverrides.preview.serverSearch")}
            value={previewQuery}
            disabled={previewSelection.length >= PREVIEW_SERVER_LIMIT}
            onChange={(event) => setPreviewQuery(event.target.value)}
          />
          <ActionButton size="sm" variant="secondary" onClick={runPreview} loading={result.loading}>
            {t("settingsPage.approvalOverrides.preview.run")}
          </ActionButton>
        </div>
        {previewQuery.trim() ? (
          <ul id={`${formId}-preview-matches`} aria-label={t("settingsPage.approvalOverrides.preview.matchesAria")} className="max-h-56 space-y-1 overflow-y-auto" data-testid="policy-preview-matches">
            {previewMatches.length === 0 ? (
              <li className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.noMatches")}</li>
            ) : previewMatches.map((server) => (
              <li key={server.id}>
                <ActionButton size="xs" variant="ghost" block className="justify-start text-left" data-preview-option={server.id} onClick={() => addPreviewServer(server.id)}>
                  <span className="font-medium text-[var(--text-primary)]">{server.name}</span>
                  <span className="text-[var(--text-muted)]">{server.host}</span>
                  {server.teamName ? <span className="text-[var(--text-secondary)]">{server.teamName}</span> : null}
                  {server.policyTags.length > 0 ? <span className="font-mono text-[var(--text-muted)]">{server.policyTags.join(t("common.listSeparator"))}</span> : null}
                </ActionButton>
              </li>
            ))}
          </ul>
        ) : null}
        {previewSelection.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="policy-preview-selection">
            <span className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.selected", { count: previewSelection.length })}</span>
            {previewSelection.map((serverId) => {
              const server = serversById.get(serverId);
              const name = server?.name ?? serverId;
              return (
                <Badge key={serverId} tone="neutral" data-preview-selected={serverId}>
                  {name}
                  {server?.teamName ? <span className="text-[var(--text-muted)]">{server.teamName}</span> : null}
                  <button type="button" className="ml-1 inline-flex items-center" aria-label={t("settingsPage.approvalOverrides.preview.removeServer", { name })} onClick={() => removePreviewServer(serverId)}>
                    <X size={12} aria-hidden />
                  </button>
                </Badge>
              );
            })}
            <ActionButton size="xs" variant="ghost" onClick={() => { setPreviewRound(0); setPreviewSelection([]); }}>
              {t("settingsPage.approvalOverrides.preview.clearSelection")}
            </ActionButton>
          </div>
        ) : null}
        {previewSelection.length >= PREVIEW_SERVER_LIMIT ? (
          <p className="text-xs text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.limitReached", { max: PREVIEW_SERVER_LIMIT })}</p>
        ) : null}
      </form>
      {previewError ? <Notice tone="danger">{previewError}</Notice> : null}
      {preview ? (
        <div data-policy-preview="" className="space-y-2 text-xs">
          <div className="flex flex-wrap gap-1.5">
            {preview.overridden ? <Badge tone="accent">{t("settingsPage.approvalOverrides.preview.overridden")}</Badge> : <Badge tone="neutral">{t("settingsPage.approvalOverrides.preview.platformOnly")}</Badge>}
            {preview.degraded ? <Badge tone="danger">{t("settingsPage.approvalOverrides.preview.degraded")}</Badge> : null}
          </div>
          <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
            {APPROVAL_FIELDS.map(({ field }) => (
              <div key={field} className="flex flex-wrap gap-1">
                <dt className="text-[var(--text-muted)]">{t(`settingsPage.approvalOverrides.field.${field}`)}{t("common.colon")}</dt>
                <dd data-effective={field} className="text-[var(--text-primary)]">{optionLabel(concretePlatformValue(preview.policies, field))}</dd>
              </div>
            ))}
            <div className="flex flex-wrap gap-1">
              <dt className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.field.aiMaxAutomationMode")}{t("common.colon")}</dt>
              <dd data-effective="aiMaxAutomationMode" className="text-[var(--text-primary)]">{ceilingLabel(preview.policies.aiMaxAutomationMode)}</dd>
            </div>
            <div className="flex flex-wrap gap-1">
              <dt className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.field.aiFullAutoAllowCritical")}{t("common.colon")}</dt>
              <dd data-effective="aiFullAutoAllowCritical" className="text-[var(--text-primary)]">{optionLabel(String(preview.policies.aiFullAutoAllowCritical))}</dd>
            </div>
          </dl>
          {preview.servers.length > 0 ? (
            <ul className="space-y-1">
              {preview.servers.map((server) => {
                const target = preview.perTarget.find((entry) => entry.serverId === server.id);
                const rules = preview.matchedRules.filter((rule) => target?.ruleIds.includes(rule.id));
                return (
                  <li key={server.id} data-preview-server={server.id} className="text-[var(--text-secondary)]">
                    <span className="font-medium text-[var(--text-primary)]">{server.name}</span>
                    {server.teamName ? <span> · {server.teamName}</span> : null}
                    {server.policyTags.length > 0 ? <span className="font-mono"> · {server.policyTags.join(", ")}</span> : null}
                    <span> · {rules.length > 0
                      ? rules.map((rule) => ruleLabel(rule.id) ?? t("settingsPage.approvalOverrides.preview.changedRule")).join(t("common.listSeparator"))
                      : t("settingsPage.approvalOverrides.preview.noRules")}</span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-[var(--text-muted)]">{t("settingsPage.approvalOverrides.preview.noServers")}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
