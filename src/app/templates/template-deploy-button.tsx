"use client";

import { useId, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { StatusBadge } from "@/components/status-badge";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { previewCommand } from "@/lib/command-template/render";
import { riskReasonKey } from "@/lib/command/risk-level";
import { riskTone } from "@/lib/command/status-tone";
import type { DeploymentPreview } from "@/lib/deployment/service";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import { ServerTargetPicker, type ServerTarget } from "@/components/command/server-target-picker";
import type { Template } from "./template-types";

/** The launcher's own approval, sent with a launch that needs one they may give. */
export type LaunchApproval = { previewVersion: string; autoApprove?: true; acknowledgeRisk?: true };

export function DeployButton({
  template,
  canReadServers = true,
  onDeploy,
  loading,
}: {
  template: Template;
  /** Without server:read there is no list of targets: said as such, not as "no servers". */
  canReadServers?: boolean;
  /** A stale draft needs a fresh server preview before the operator can try again. */
  onDeploy: (t: Template, s: string[], v: Record<string, string>, approval: LaunchApproval) => Promise<boolean | "changed">;
  loading: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return open ? (
    <DeployPanel template={template} canReadServers={canReadServers} onDeploy={onDeploy} loading={loading} onClose={() => setOpen(false)} />
  ) : (
    <ActionButton size="sm" type="button" variant="outline" onClick={() => setOpen(true)}>
      {t("templatesPage.action.deploy")}
    </ActionButton>
  );
}

function DeployPanel({ template, canReadServers, onDeploy, loading, onClose }: Required<Parameters<typeof DeployButton>[0]> & { onClose: () => void }) {
  const { t } = useI18n();
  const deployFormId = useId();
  const [vars, setVars] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<ServerTarget[]>([]);
  const [enabledCount, setEnabledCount] = useState<number | null>(null);
  const [asking, setAsking] = useState(false);

  const serverIds = selected.map((row) => row.id);
  const complete = serverIds.length > 0 && template.variables.every((name) => vars[name]?.trim());
  const draft = complete ? JSON.stringify({ templateId: template.id, serverIds, variables: vars }) : null;
  // What the server says this launch will do, asked while the form is filled in: whether it runs at once, and what is
  // wrong with a value before the button is pressed.
  const check = useApiResource<DeploymentPreview | null>({
    key: draft,
    debounceMs: 400,
    fetcher: async (signal) => (await api.post<{ preview: DeploymentPreview }>("/api/deployments/preview", JSON.parse(draft ?? "{}"), { signal })).preview,
    errorFallback: t("templatesPage.deploy.checkFailed"),
  });
  const launch = draft && !check.loading && !check.error ? check.data : null;
  const elevated = Boolean(launch && (launch.denylisted || launch.riskLevel === "high" || launch.riskLevel === "critical"));
  // Somebody else has to approve only where the launcher may not.
  const waits = Boolean(launch?.requiresApproval && !launch.canSelfApprove);
  const send = () => {
    if (!launch?.previewVersion) return;
    const approval: LaunchApproval = { previewVersion: launch.previewVersion };
    if (launch.requiresApproval && launch.canSelfApprove) {
      approval.autoApprove = true;
      if (launch.requiresRiskAck) approval.acknowledgeRisk = true;
    }
    void onDeploy(template, serverIds, vars, approval).then((result) => {
      setAsking(false);
      if (result === "changed") void check.reload();
      else if (result) onClose();
    });
  };

  // Local interpolation is a typing aid. Once checked, display only the server's actual shell rendering.
  const preview = template.bodyHidden ? null : launch ? launch.renderedCommand || null : previewCommand(template.command, vars);
  const rollbackPreview = template.bodyHidden ? null : launch ? launch.renderedRollbackCommand
    : template.rollbackCommand ? previewCommand(template.rollbackCommand, vars) : null;

  return (
    <div data-template-deploy="" className="w-full min-w-0 space-y-2.5">
      {template.variables.map((v) => {
        const variableInputId = `${deployFormId}-${v}`;
        return (
          <div key={v} className="flex items-center gap-2">
            <label htmlFor={variableInputId} className="ui-label w-24 shrink-0 font-mono text-[var(--warning)]">
              {t("templatesPage.variable", { name: v })}
            </label>
            <input
              id={variableInputId}
              value={vars[v] ?? ""}
              onChange={(e) => setVars((prev) => ({ ...prev, [v]: e.target.value }))}
              placeholder={`{{${v}}}`}
              className={cn(UI_INPUT, "flex-1 py-1 font-mono text-xs")}
            />
          </div>
        );
      })}
      <section aria-label={t("templatesPage.deploy.preview")} className="space-y-1">
        <p className="ui-label">{t("templatesPage.deploy.preview")}</p>
        {preview === null ? (
          <p className="text-xs text-[var(--text-muted)]">{t("templatesPage.deploy.previewHidden")}</p>
        ) : (
          <pre data-inset="" data-testid="template-deploy-preview" className="max-h-32 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs text-[var(--text-secondary)]">{preview}</pre>
        )}
        {template.variables.length > 0 ? <p className="text-xs text-[var(--text-muted)]">{t("templatesPage.deploy.valuesAreData")}</p> : null}
        {rollbackPreview ? (
          <>
            <p className="ui-label">{t("templatesPage.deploy.previewRollback")}</p>
            <pre data-inset="" className="max-h-24 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs text-[var(--text-secondary)]">{rollbackPreview}</pre>
          </>
        ) : null}
      </section>
      {!canReadServers ? (
        // A missing permission is not an empty fleet: say which, so the reader knows whom to ask.
        <p className="text-xs text-[var(--text-muted)]" data-testid="template-deploy-no-permission">{t("templatesPage.deploy.noServerPermission")}</p>
      ) : enabledCount === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">{t("templatesPage.deploy.noServers")}</p>
      ) : (
        <ServerTargetPicker kind="deployment" selected={selected} onChange={setSelected} onEnabledCount={setEnabledCount} />
      )}
      <div aria-live="polite" className="text-xs text-[var(--text-secondary)]">
        {!draft ? null : check.error ? <Notice tone="danger" compact>{check.error}</Notice> : launch ? (
          <p className="flex flex-wrap items-center gap-2" data-launch={waits ? "waits" : elevated ? "asks" : "runs"}>
            <StatusBadge tone={riskTone(launch.riskLevel)} size="sm">{t("requestsPage.card.risk", { risk: t(`requestsPage.risk.${launch.riskLevel}`) })}</StatusBadge>
            <span>{t(waits ? "templatesPage.deploy.willWait" : elevated ? "templatesPage.deploy.willAsk" : "templatesPage.deploy.willRun")}</span>
            {waits ? <span className="text-[var(--text-muted)]">{t(`commandsPage.approvalReason.${launch.reason}`)}</span> : null}
          </p>
        ) : check.loading ? <InlineLoading label={t("templatesPage.deploy.checking")} /> : null}
      </div>
      <div className="flex gap-2">
        <ActionButton size="sm" type="button" variant="primary" loading={loading} disabled={loading || !launch?.previewVersion} onClick={() => (elevated && !waits ? setAsking(true) : send())}>
          {t(waits ? "templatesPage.action.submitApproval" : "templatesPage.action.runNow")}
        </ActionButton>
        <ActionButton size="sm" type="button" variant="secondary" onClick={onClose}>
          {t("templatesPage.action.cancel")}
        </ActionButton>
      </div>
      <ConfirmDialog
        open={asking && launch !== null}
        title={t("templatesPage.deploy.confirmTitle", { name: template.name })}
        description={launch ? (
          <div className="space-y-2 text-sm">
            <ul className="list-inside list-disc text-xs text-[var(--text-secondary)]">{launch.riskReasons.map((reason) => <li key={reason}>{t(riskReasonKey(reason))}</li>)}</ul>
            <p className="text-xs">{t("commandsPage.targetCount", { count: launch.targetCount })}{t("common.colon")}{selected.map((row) => row.name).join(t("common.listSeparator"))}</p>
            {preview ? <pre data-inset="" className="max-h-40 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs">{preview}</pre> : null}
          </div>
        ) : undefined}
        cancelLabel={t("templatesPage.action.cancel")}
        confirmLabel={t("templatesPage.action.confirmRun")}
        confirmVariant="danger-solid"
        busy={loading}
        closeOnBackdrop={false}
        onCancel={() => setAsking(false)}
        onConfirm={send}
      />
    </div>
  );
}
