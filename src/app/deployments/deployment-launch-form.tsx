"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { extractVariables, previewCommand } from "@/lib/command-template/render";
import { riskReasonKey } from "@/lib/command/risk-level";
import { useIdempotencyKey } from "@/lib/hooks/use-idempotency-key";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { ApiError } from "@/lib/http/api-client-error";
import { api } from "@/lib/http/api-client";
import { UNSUCCESSFUL_DEPLOYMENT_STATUSES } from "@/lib/deployment/status";
import type { DeploymentPreview } from "@/lib/deployment/service";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { UI_INPUT } from "@/lib/ui/classes";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { CommandText } from "@/components/command-text";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge, Notice } from "@/components/ui-primitives";
import { Disclosure } from "@/components/ui/disclosure";
import { DEFAULT_ROLLOUT, RolloutFields, type Rollout } from "@/components/command/rollout-fields";
import { ServerTargetPicker, type ServerTarget } from "@/components/command/server-target-picker";
import { TargetSummary } from "@/components/command/target-summary";

type DeploymentTemplateOption = {
  bodyHidden?: boolean;
  id: string;
  name: string;
  description?: string | null;
  command: string;
  variables?: string[];
};

type DeploymentDraft = {
  templateId: string;
  serverIds: string[];
  variables: Record<string, string>;
  reason?: string;
} & Partial<Rollout>;

function uniqueVariables(template?: DeploymentTemplateOption) {
  return template ? [...new Set([...(template.variables ?? []), ...extractVariables(template.command)])] : [];
}

type LaunchFormProps = {
  templates: DeploymentTemplateOption[];
  nextCursor?: string | null;
  canCreateCommand?: boolean;
  /** Platform administrator: the review names where the approval policy is set. */
  canManagePolicy?: boolean;
};

function useDeploymentLaunch({ templates: initialTemplates, nextCursor: initialCursor = null }: LaunchFormProps) {
  const { t } = useI18n();
  const router = useRouter();
  const { addToast } = useToast();
  const [more, setMore] = useState<{ initial: DeploymentTemplateOption[]; templates: DeploymentTemplateOption[]; nextCursor: string | null } | null>(null);
  // Two server renders can carry the same cursor but different permissions.
  const [page, setPage] = useState({ initial: initialTemplates, revision: 0 });
  if (page.initial !== initialTemplates) setPage({ initial: initialTemplates, revision: page.revision + 1 });
  const [verified, setVerified] = useState<{ initial: DeploymentTemplateOption[]; template: DeploymentTemplateOption } | null>(null);
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  // A fresh server page (including a scope or permission change) supersedes all its old continuations.
  const current = more?.initial === initialTemplates ? more : null;
  const pageTemplates = (current?.templates ?? initialTemplates).filter(template => !template.bodyHidden);
  const pinned = verified?.initial === initialTemplates && !verified.template.bodyHidden ? verified.template : null;
  const templates = pinned && !pageTemplates.some(row => row.id === pinned.id) ? [...pageTemplates, pinned] : pageTemplates;
  const nextCursor = current ? current.nextCursor : initialCursor;
  async function loadMoreTemplates() {
    if (!nextCursor || loadingTemplates) return;
    setLoadingTemplates(true);
    try {
      const page = await api.get<{ templates: DeploymentTemplateOption[]; nextCursor: string | null }>(`/api/deployments?view=templates&after=${encodeURIComponent(nextCursor)}`);
      const byId = new Map([...templates, ...page.templates].map(row => [row.id, row]));
      setMore({ initial: initialTemplates, templates: [...byId.values()], nextCursor: page.nextCursor });
    } catch (err) {
      addToast("error", getErrorMessage(err, t("deploymentsPage.launch.loadTemplatesFailed")));
    } finally {
      setLoadingTemplates(false);
    }
  }
  const [enabledCount, setEnabledCount] = useState<number | null>(null);
  const [selected, setSelected] = useState<ServerTarget[]>([]);
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? "");
  const [values, setValues] = useState<Record<string, string>>({});
  const [receipt, setReceipt] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { keyFor, settle } = useIdempotencyKey();
  const formRef = useRef<HTMLFormElement>(null);
  // Rollout of a multi-server deployment. The first target in the list sent is the canary.
  const [rollout, setRollout] = useState(DEFAULT_ROLLOUT);
  const [canaryId, setCanaryId] = useState("");
  // The review step: what the server says this launch will do, shown before it is sent.
  const [reviewed, setReview] = useState<{ draft: DeploymentDraft; templateName: string; templateCommand: string; preview: DeploymentPreview } | null>(null);
  const review = reviewed?.draft.templateId === templateId ? reviewed : null;
  const [autoApprove, setAutoApprove] = useState(false);
  const multiTarget = selected.length > 1;
  const canary = selected.find((row) => row.id === canaryId) ?? selected[0];
  const label = (key: string, value: string) => labelOr(t, key, value);
  const selectedTemplate = templates.find((template) => template.id === templateId);
  // A rename does not change what was reviewed. An edit or newly redacted body requires a fresh preview.
  if (review && selectedTemplate && review.templateCommand !== selectedTemplate.command) setReview(null);
  const variables = uniqueVariables(selectedTemplate);
  function clearSelection(message: string) {
    setTemplateId("");
    setValues({});
    setReview(null);
    setError(message);
  }

  useApiResource({
    key: templateId && !selectedTemplate ? JSON.stringify([page.revision, initialCursor, templateId]) : null,
    // A complete first page already answers the lookup.
    fetcher: async (signal) => initialCursor
      ? api.get<{ template: DeploymentTemplateOption | null }>(
        `/api/deployments?view=template&id=${encodeURIComponent(templateId)}`, { signal },
      )
      : { template: null },
    onSuccess: ({ template }) => {
      if (template?.id === templateId && !template.bodyHidden) setVerified({ initial: initialTemplates, template });
      else clearSelection(t("deploymentsPage.launch.noTemplate"));
    },
    onError: (err) => clearSelection(getErrorMessage(err, t("deploymentsPage.launch.loadTemplatesFailed"))),
  });

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!selectedTemplate || pending || review) return;
    setError(null);
    setPending(true);
    try {
      const form = e.currentTarget;
      const fd = new FormData(form);
      const vars: Record<string, string> = {};
      for (const name of variables) {
        const val = String(fd.get(`variables.${name}`) ||"").trim();
        vars[name] = val;
      }
      const ids = selected.map(row => row.id);
      if (ids.length === 0) {
        setError(t("deploymentsPage.launch.noServerSelected"));
        setPending(false);
        return;
      }
      const staged = ids.length > 1;
      // The canary is the first target dispatched: it leads the list that is sent.
      const serverIds = staged && rollout.canaryFirst && canary ? [canary.id, ...ids.filter((id) => id !== canary.id)] : ids;
      const reason = String(fd.get("reason") ||"").trim();
      const draft: DeploymentDraft = {
        templateId: selectedTemplate.id,
        serverIds,
        variables: vars,
        reason: reason || undefined,
        // Rollout only means something with more than one target.
        ...(staged ? rollout : {}),
      };
      const { preview } = await api.post<{ preview: DeploymentPreview }>("/api/deployments/preview", draft);
      setAutoApprove(false);
      setReview({ draft, templateName: selectedTemplate.name, templateCommand: selectedTemplate.command, preview });
    } catch (err) {
      const msg = getErrorMessage(err, t("deploymentsPage.launch.errorFallback"));
      setError(msg);
      addToast("error", msg);
    } finally {
      setPending(false);
    }
  }

  /** Step two: the reviewed launch is sent, with the launcher's own approval when they chose (and may give) it. */
  async function launch() {
    if (!review?.preview.previewVersion || pending || selectedTemplate?.id !== review.draft.templateId) return;
    const selfApprove = review.preview.requiresApproval && review.preview.canSelfApprove && autoApprove;
    setError(null);
    setPending(true);
    try {
      const body = JSON.stringify({
        ...review.draft,
        previewVersion: review.preview.previewVersion,
        ...(selfApprove ? { autoApprove: true, ...(review.preview.requiresRiskAck ? { acknowledgeRisk: true } : {}) } : {}),
      });
      const result = await api.post<{ deployment?: { id: string; status?: string } }>("/api/deployments", body, {
        headers: { "Idempotency-Key": keyFor(body) },
      });
      settle();
      if (UNSUCCESSFUL_DEPLOYMENT_STATUSES.has(result?.deployment?.status ?? "")) {
        const message = t("deploymentsPage.launch.errorFallback");
        setError(message);
        addToast("error", message);
        return;
      }
      addToast("success", t(result?.deployment?.status === "PENDING" ? "deploymentsPage.launch.toast.success" : "deploymentsPage.launch.toast.started"));
      setReceipt(result?.deployment?.id ?? "");
      setReview(null);
      setValues({});
      formRef.current?.reset();
      setSelected([]);
      setRollout(DEFAULT_ROLLOUT);
      setCanaryId("");
      setTemplateId(templates[0]?.id ?? "");
      router.refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setReview(null);
        router.refresh();
      }
      const msg = getErrorMessage(err, t("deploymentsPage.launch.errorFallback"));
      setError(msg);
      addToast("error", msg);
    } finally {
      setPending(false);
    }
  }

  const preview = review?.preview;
  const selfApproving = Boolean(preview?.requiresApproval && preview.canSelfApprove && autoApprove);
  const elevated = Boolean(preview && (preview.denylisted || preview.riskLevel === "high" || preview.riskLevel === "critical"));

  return {
    templates, nextCursor, loadingTemplates, loadMoreTemplates, templateId, setTemplateId, selectedTemplate,
    variables, values, setValues, selected, setSelected, enabledCount, setEnabledCount, multiTarget, canary,
    setCanaryId, rollout, setRollout, receipt, error, setError, pending, formRef, handleSubmit, launch,
    review, setReview, preview, selfApproving, elevated, autoApprove, setAutoApprove, label,
  };
}

export function DeploymentLaunchForm(props: LaunchFormProps) {
  const { canCreateCommand, canManagePolicy = false } = props;
  const { t } = useI18n();
  const {
    templates, nextCursor, loadingTemplates, loadMoreTemplates, templateId, setTemplateId, selectedTemplate,
    variables, values, setValues, selected, setSelected, enabledCount, setEnabledCount, multiTarget, canary,
    setCanaryId, rollout, setRollout, receipt, error, setError, pending, formRef, handleSubmit, launch,
    review, setReview, preview, selfApproving, elevated, autoApprove, setAutoApprove, label,
  } = useDeploymentLaunch(props);

  if (templates.length === 0 && !nextCursor) {
    return (
      <Notice tone="warning" className="mt-4">
        {t("deploymentsPage.launch.noTemplateHint")}
        <ButtonLink href="/templates" size="sm">{t("deploymentsPage.launch.templatesLink")}</ButtonLink>
        {canCreateCommand && <ButtonLink href="/commands" size="sm">{t("deploymentsPage.oneOff")}</ButtonLink>}
      </Notice>
    );
  }

  if (enabledCount === 0) return (
    <Notice tone="warning" title={t("deploymentsPage.launch.noVpsTitle")} className="mt-4">
      <p>{t("deploymentsPage.launch.noVpsDesc")}</p>
      <ButtonLink href="/servers" size="sm" variant="warning">{t("deploymentsPage.launch.addVps")}</ButtonLink>
    </Notice>
  );

  /** Step one: ask the server what this launch would do, and show it. Nothing is deployed yet. */
  return (
    <form ref={formRef} onSubmit={handleSubmit} className="mt-4 grid gap-4">
      <div className="grid gap-3 md:grid-cols-2">
        <label className="ui-label grid gap-1.5">
          {t("deploymentsPage.launch.templateLabel")}
          <select
            name="templateId"
            required
            value={selectedTemplate?.id ?? ""}
            onChange={(event) => { setTemplateId(event.target.value); setValues({}); setReview(null); setError(null); }}
            className={UI_INPUT}
          >
            {!selectedTemplate && <option disabled value="">{t(templateId ? "common.loading" : "deploymentsPage.launch.noTemplate")}</option>}
            {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
          </select>
        </label>
        <label className="ui-label grid gap-1.5">
          {t("deploymentsPage.launch.reasonLabel")}
          <input name="reason" maxLength={500} placeholder={t("deploymentsPage.launch.reasonPlaceholder")} className={UI_INPUT} />
        </label>
      </div>

      {nextCursor && <div><ActionButton type="button" size="sm" disabled={loadingTemplates} onClick={loadMoreTemplates}>{t("deploymentsPage.launch.moreTemplates")}</ActionButton></div>}
      {selectedTemplate?.description && <p className="text-xs text-[var(--text-muted)]">{selectedTemplate.description}</p>}

      {variables.length > 0 ? (
        <div data-inset className="p-4">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h3 className="ui-title-group">{t("deploymentsPage.launch.variablesTitle")}</h3>
            <span className="text-xs text-[var(--text-muted)]">{t("deploymentsPage.launch.variablesHint")}</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {variables.map((name) => (
              <label key={name} className="ui-label grid gap-1.5">
                {name}
                <input name={`variables.${name}`} value={values[name] ?? ""} onChange={e => setValues({ ...values, [name]: e.target.value })} required placeholder={t("deploymentsPage.launch.variablePlaceholder", { name })} className={UI_INPUT} />
              </label>
            ))}
          </div>
        </div>
      ) : selectedTemplate ? (
        <p data-inset="" className="px-4 py-3 text-xs text-[var(--text-muted)]">{t("deploymentsPage.launch.noVariables")}</p>
      ) : null}

      <div>
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3 className="ui-title-group shrink-0">{t("deploymentsPage.launch.targetVpsTitle")}</h3>
          <span className="text-xs text-[var(--text-muted)]">{t("deploymentsPage.launch.targetVpsHint")}</span>
        </div>
        <ServerTargetPicker kind="deployment" selected={selected} onChange={setSelected} onEnabledCount={setEnabledCount} />
      </div>

      {/* Staging only means something across several servers: one target has no canary and nobody to stop for. */}
      {multiTarget && (
        <fieldset data-inset className="grid gap-3 p-4" data-deployment-rollout>
          <legend className="ui-title-group px-1">{t("deploymentsPage.launch.rolloutTitle")}</legend>
          <p className="text-xs text-[var(--text-muted)]">{t("deploymentsPage.launch.rolloutHint")}</p>
          <RolloutFields targets={selected} canaryId={canary?.id ?? ""} onCanary={setCanaryId} value={rollout} onChange={setRollout} />
        </fieldset>
      )}

      {selectedTemplate?.command && <Disclosure variant="inset" title={t("deploymentsPage.launch.previewCommand")}>
        <code className="ui-mono block max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--surface-elevated)] p-3 text-xs text-[var(--text-secondary)]">{previewCommand(selectedTemplate.command, values)}</code>
      </Disclosure>}

      {receipt && <Notice tone="success" compact><ButtonLink href={`/deployments?deploymentId=${encodeURIComponent(receipt)}`} size="sm">{t("deploymentsPage.launch.viewRun")}</ButtonLink></Notice>}
      {error && !review && <Notice tone="danger" compact>{error}</Notice>}
      <ActionButton type="submit" variant="primary" disabled={pending || !selectedTemplate} className="w-fit">{pending && !review ? t("deploymentsPage.launch.previewing") : t("deploymentsPage.launch.review")}</ActionButton>

      <ConfirmDialog
        open={review !== null}
        title={t("deploymentsPage.launch.reviewTitle", { name: review?.templateName ?? "" })}
        busy={pending || !selectedTemplate || !preview?.previewVersion}
        closeOnBackdrop={false}
        error={review ? error : null}
        cancelLabel={t("common.cancel")}
        confirmLabel={preview?.requiresApproval && !selfApproving ? t("deploymentsPage.launch.submit") : t("deploymentsPage.launch.deployNow")}
        confirmVariant={elevated && (!preview?.requiresApproval || selfApproving) ? "danger-solid" : "primary"}
        onCancel={() => { if (!pending) { setReview(null); setError(null); } }}
        onConfirm={launch}
        description={preview && review && selectedTemplate ? (
          <div className="space-y-3 text-sm" data-deployment-review>
            <p className="flex flex-wrap items-center gap-2">
              <Badge tone={elevated ? "danger" : "accent"} data-risk={preview.riskLevel}>{label(`aiPage.risk.${preview.riskLevel}`, preview.riskLevel)}</Badge>
              <strong>{t(preview.requiresApproval ? "deploymentsPage.launch.willWait" : "deploymentsPage.launch.willRun")}</strong>
            </p>
            <p className="text-xs text-[var(--text-secondary)]" data-approval-reason={preview.reason}>
              {label(`commandsPage.approvalReason.${preview.reason}`, preview.reason)}
              {canManagePolicy && preview.requiresApproval ? <> <Link href="/settings#approval-overrides" className="font-medium text-[var(--accent)] underline underline-offset-2">{t("commandsPage.approvalPolicyLink")}</Link></> : null}
            </p>
            {preview.riskReasons.length > 0 && (
              <ul className="list-inside list-disc text-xs text-[var(--text-secondary)]">
                {preview.riskReasons.map((reason) => <li key={reason}>{label(riskReasonKey(reason), reason)}</li>)}
              </ul>
            )}
            {preview.denylisted && <Notice tone="danger" compact>{t("commandsPage.denylisted")}</Notice>}
            {preview.policy?.degraded && <Notice tone="warning" compact>{t("commandsPage.policyDegraded")}</Notice>}
            <p className="text-xs text-[var(--text-secondary)]">
              {t("commandsPage.targetCount", { count: preview.targetCount })}
              {review.draft.canaryFirst && preview.targets[0] ? <> · {t("deploymentsPage.launch.canarySummary", { name: preview.targets[0].name })}</> : null}
              {review.draft.stopOnFailure ? <> · {t("commandsPage.stopOnFailure")}</> : null}
            </p>
            <TargetSummary targets={preview.targets} firstBatch={review.draft.canaryFirst ? 1 : review.draft.maxConcurrency} />
            {preview.renderedCommand && <CommandText command={preview.renderedCommand} />}
            {preview.renderedRollbackCommand && (
              <div><p>{t("templatesPage.deploy.previewRollback")}</p><CommandText command={preview.renderedRollbackCommand} /></div>
            )}
            {!preview.hasRollbackCommand && <Notice tone="warning" compact>{t("deploymentsPage.launch.noRollbackWarning")}</Notice>}
            {preview.requiresApproval && preview.canSelfApprove && (
              <label className="flex items-start gap-2 text-xs">
                <input type="checkbox" className="mt-0.5 shrink-0" checked={autoApprove} onChange={(event) => { setAutoApprove(event.target.checked); setError(null); }} />
                <span>{t("deploymentsPage.launch.selfApprove")}</span>
              </label>
            )}
            {selfApproving && preview.requiresRiskAck && <Notice tone="danger" compact>{t("deploymentsPage.launch.riskAck")}</Notice>}
          </div>
        ) : undefined}
      />
    </form>
  );
}
