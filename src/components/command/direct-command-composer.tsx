"use client";

import { useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import Link from "next/link";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EmptyState } from "@/components/page-shell";
import { EditorSnippetPicker, homogeneousTargetOs } from "@/components/snippet-picker";
import { Badge, Notice } from "@/components/ui-primitives";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { WindowsCommandHint } from "@/components/windows-command-hint";
import { riskReasonKey } from "@/lib/command/risk-level";
import { MAX_PUBLIC_COMMAND_TARGETS } from "@/lib/command/schema";
import { commandStatusTone } from "@/lib/command/status-tone";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useIdempotencyKey } from "@/lib/hooks/use-idempotency-key";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { MAX_COMMAND_BODY_LENGTH, extractSnippetVariables, substituteSnippetVariables } from "@/lib/snippet/variables";
import { UI_INPUT } from "@/lib/ui/classes";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { CommandOutputButton } from "@/components/command/command-output-button";
import { CommandTargetResults, type CommandTargetDetail } from "@/components/command/command-target-results";
import { StatusBadge } from "@/components/status-badge";
import { ServerTargetPicker, type ServerTarget } from "@/components/command/server-target-picker";
import { ServerTargetStatus, type ServerTargetReason } from "@/components/command/server-target-status";
import { ReachableFirst } from "@/components/command/reachable-first";
import { DEFAULT_ROLLOUT, RolloutFields, type Rollout } from "@/components/command/rollout-fields";

export type CommandTargetOption = {
  id: string;
  name: string;
  host: string;
  operatingSystem?: "LINUX" | "WINDOWS";
  available?: boolean;
  reason?: ServerTargetReason;
  unavailableReason?: string;
};
export type CommandDraft = { command?: string; title?: string; reason?: string; serverIds?: string[]; fromSnippet?: boolean;
  peerReview?: boolean; reviewComment?: string;
  canaryFirst?: boolean; maxConcurrency?: number; stopOnFailure?: boolean; originalCanaryId?: string | null };
export type ComposerProps = {
  servers: CommandTargetOption[]; allowDirectExecution: boolean; remoteTargets?: boolean; canReadRequests?: boolean;
  canReadTasks?: boolean; canReadSavedSnippets?: boolean; canAddServers?: boolean; initial?: CommandDraft;
  /** Platform administrator: a preview that waits because of the approval policy names where that policy is set. */
  canManagePolicy?: boolean;
};
type Preview = { riskLevel: string; riskReasons: string[]; denylisted: boolean; requiresApproval: boolean; effectivePolicy: string;
  /** Why a chosen server would not run the whole command: it is not accepted like this. */
  refusal?: string | null;
  /** Why the server decided as it did (policy always / high risk / denylisted / no execute permission / requested). */
  reason?: string;
  /** Without asking for review, this caller's command would run directly. */
  canBypassApproval?: boolean;
  policy?: { overridden: boolean; degraded: boolean; platformPolicy: string; matchedRules: { id: string; scope: string; serverTag: string | null }[];
    /** The targets whose policy is the strictest one, which is the one that applies to the whole request. */
    strictestTargetIds?: string[] } };
/** A request in one of these has not finished: its receipt follows it. */
const RECEIPT_IN_FLIGHT = new Set(["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"]);
/** About ten minutes of following a receipt; after that the links say where to look. */
const RECEIPT_POLL_LIMIT = 200;
type Receipt = { id: string; status: string; riskLevel: string; targets: unknown[]; requiresApproval: boolean; followingEnded?: boolean;
  /** What each server answered so far, once the request has been read again. */
  results?: CommandTargetDetail[] };
type Template = { name: string; description?: string; command: string };

function ReceiptStatus({ initial, canReadRequests, canReadTasks }: {
  initial: Receipt;
  canReadRequests?: boolean;
  canReadTasks?: boolean;
}) {
  const { t } = useI18n();
  const [receipt, setReceipt] = useState(initial);
  const { id, status, riskLevel } = receipt;
  const following = canReadRequests && !receipt.followingEnded && RECEIPT_IN_FLIGHT.has(status);
  const polls = useRef(0);
  useResourcePolling({
    key: following ? id : null,
    // The dispatch response already gave the first status.
    initialData: null,
    intervalSeconds: 3,
    fetcher: (signal) => {
      if (++polls.current > RECEIPT_POLL_LIMIT) return Promise.resolve(null);
      return api.get<{ command: { status: string; commandHidden?: boolean; targets?: CommandTargetDetail[] } }>(
        `/api/commands/${encodeURIComponent(id)}`, { signal },
      );
    },
    onSuccess: (answer) => {
      const latest = answer?.command;
      if (answer && !latest?.status) return;
      setReceipt((current) => {
        if (!latest) return { ...current, followingEnded: true };
        return { ...current, status: latest.status, results: latest.commandHidden ? undefined : latest.targets };
      });
    },
  });
  const awaitingRun = status === "PENDING_APPROVAL" || status === "REJECTED";
  const results = !awaitingRun && receipt.results?.length ? receipt.results : null;
  return (
    <>
      <h2 className="ui-title-section">{t("commandsPage.receipt")}</h2>
      {status === "PENDING_APPROVAL" && <p>{t("serversPage.command.approvalSuccess")}</p>}
      {["APPROVED", "RUNNING"].includes(status) && <p>{t("serversPage.command.success")}</p>}
      <p className="flex flex-wrap items-center gap-2">
        <StatusBadge data-receipt-status={status} tone={commandStatusTone(status)}>{getDomainStatusLabel(t, status)}</StatusBadge>
        {riskLevel && <Badge>{t("requestsPage.card.risk", { risk: t(`aiPage.risk.${riskLevel.toLowerCase()}`) })}</Badge>}
        {!results && <span className="text-sm">{t("commandsPage.targetCount", { count: receipt.targets.length })}</span>}
      </p>
      {results && <CommandTargetResults targets={results} />}
      {following && <p className="text-xs text-[var(--text-muted)]">{t("commandsPage.receiptFollowing")}</p>}
      <div className="flex flex-wrap gap-2">
        {canReadRequests && !results && !awaitingRun && <CommandOutputButton commandRequestId={id} canCreateCommands size="md" />}
        {canReadRequests && <ButtonLink href={commandRequestHref(id)}>{t("commandsPage.openRequest")}</ButtonLink>}
        {canReadTasks && <ButtonLink variant="secondary" href="/operation-tasks">{t("commandsPage.openTasks")}</ButtonLink>}
      </div>
    </>
  );
}

function LocalCommandTargets({ servers, selected, preselected = [], setSelected, canAddServers }: {
  servers: CommandTargetOption[];
  selected: string[];
  /** Named in the address (`?serverId=`): one that cannot be reached is left unchecked, with its reason in sight. */
  preselected?: readonly string[];
  setSelected: Dispatch<SetStateAction<string[]>>;
  canAddServers?: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  if (!servers.length) return (
    <EmptyState
      title={t("commandsPage.noServers")}
      text={t(canAddServers ? "commandsPage.addFirstServer" : "commandsPage.askForServer")}
      action={canAddServers && <ButtonLink href="/servers#servers-create">{t("serversPage.tabs.addVps")}</ButtonLink>}
    />
  );
  const available = servers.filter(s => s.available !== false);
  const needle = query.trim().toLowerCase();
  const visible = servers.filter(s => `${s.name} ${s.host} ${s.operatingSystem ?? ""}`.toLowerCase().includes(needle));
  return <>
    <input type="search" className={UI_INPUT} aria-label={t("serversPage.inventory.search")} placeholder={t("serversPage.inventory.search")}
      value={query} onChange={event => setQuery(event.target.value)} />
    <div className="flex flex-wrap gap-2">
      <ActionButton variant="secondary" disabled={!available.length}
        onClick={() => setSelected(prev => [...new Set([...prev, ...available.map(s => s.id)])])}>
        {t("serversPage.command.selectAllEnabled")}
      </ActionButton>
      <ActionButton variant="secondary" disabled={!selected.length} onClick={() => setSelected([])}>
        {t("serversPage.command.deselectAll")}
      </ActionButton>
    </div>
    <div className="grid max-h-72 gap-2 overflow-auto sm:grid-cols-2">
      <ReachableFirst rows={visible} chosen={id => selected.includes(id) || preselected.includes(id)} gridClassName="grid gap-2 sm:grid-cols-2">{s => (
        <div key={s.id} data-tile className="min-w-0 break-words p-2 text-sm">
          <label className="flex items-start gap-3">
            <input type="checkbox" disabled={s.available === false} checked={selected.includes(s.id)}
              onChange={event => setSelected(event.target.checked ? [...selected, s.id] : selected.filter(id => id !== s.id))} />
            <span className="min-w-0">
              {s.name} {s.operatingSystem && <Badge>{s.operatingSystem}</Badge>}
              <code className="block">{s.host}</code>
              {!s.reason && <small>{s.available === false ? s.unavailableReason : t("commandsPage.available")}</small>}
            </span>
          </label>
          {s.reason && <div className="pl-6"><ServerTargetStatus serverId={s.id} reason={s.reason} /></div>}
        </div>
      )}</ReachableFirst>
    </div>
    {!visible.length && <p>{t("serversPage.inventory.noResults")}</p>}
  </>;
}

export function DirectCommandComposer({ servers, allowDirectExecution, remoteTargets, canReadRequests, canReadTasks, canReadSavedSnippets, canAddServers, initial, canManagePolicy = false }: ComposerProps) {
  const { t } = useI18n();
  const riskLabel = (level: string) => t(`aiPage.risk.${level.toLowerCase()}`);
  const riskReason = (reason: string) => labelOr(t, riskReasonKey(reason), reason);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [command, setCommand] = useState(initial?.command ?? "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [reason, setReason] = useState(initial?.reason ?? "");
  const [originalText, setOriginalText] = useState(() => ({ command, title, reason }));
  const [variables, setVariables] = useState<Record<string, string>>({});
  const names = initial?.fromSnippet ? extractSnippetVariables(command).filter(n => !n.startsWith(".")) : [];
  const complete = names.every(n => Object.hasOwn(variables, n) && variables[n]?.trim());
  const body = (names.length ? substituteSnippetVariables(command, variables) : command).trim();
  // A blank title gets a neutral label, never a piece of the command: titles reach approval lists, notifications
  // and the audit trail, whose readers may not be allowed to see the command itself.
  const defaultTitle = t("serversPage.command.title");
  const [peer, setPeer] = useState(allowDirectExecution && Boolean(initial?.peerReview));
  const [selection, setSelected] = useState(initial?.serverIds ?? []);
  const [remote, setRemote] = useState<ServerTarget[]>([]);
  const byId = useMemo(() => new Map([...servers, ...remote].map(s => [s.id, s])), [servers, remote]);
  const selected = useMemo(() => selection.filter(id => byId.has(id) && byId.get(id)?.available !== false), [selection, byId]);
  const [rollout, setRollout] = useState<Rollout>({
    canaryFirst: initial?.canaryFirst ?? DEFAULT_ROLLOUT.canaryFirst,
    maxConcurrency: initial?.maxConcurrency ?? DEFAULT_ROLLOUT.maxConcurrency,
    stopOnFailure: initial?.stopOnFailure ?? DEFAULT_ROLLOUT.stopOnFailure,
  });
  const [confirmedCanary, setConfirmedCanary] = useState(() => {
    if (!initial?.canaryFirst) return undefined;
    return initial.originalCanaryId === undefined ? initial.serverIds?.[0] ?? null : initial.originalCanaryId;
  });
  // Staging (a canary, a concurrency limit, stopping at the first failure) only means something across several
  // targets: with one selected the controls are not shown and none of it is sent. A canary that is already set
  // (a rerun whose other targets are gone) keeps them in view: dropping it silently would run unstaged what was
  // reviewed as staged, so the operator replaces or switches it off themselves.
  const staged = selected.length > 1 || rollout.canaryFirst;
  const needsCanary = rollout.canaryFirst && confirmedCanary !== undefined && (!selected.length || selected[0] !== confirmedCanary);
  const targets = selected.map(id => byId.get(id)!);
  const emptyInventory = !remoteTargets && servers.length === 0;
  const [save, setSave] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const [description, setDescription] = useState("");
  const [templateFailed, setTemplateFailed] = useState<Template | null>(null);
  const [templateSaved, setTemplateSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const { keyFor, settle } = useIdempotencyKey("command-ui:");
  const { discardDialog } = useUnsavedChangesGuard({
    dirty: !receipt && (
      command !== originalText.command || title !== originalText.title || reason !== originalText.reason ||
      Object.values(variables).some(Boolean) || templateName !== "" || description !== ""
    ),
  });
  const previewPayload = { command: body, serverIds: selected, ...(staged ? rollout : DEFAULT_ROLLOUT), ...(!allowDirectExecution || peer ? { approvalRequired: true } : {}) };
  const validBody = !!body && complete && body.length <= MAX_COMMAND_BODY_LENGTH;
  const withinTargetLimit = selected.length <= MAX_PUBLIC_COMMAND_TARGETS;
  const previewKey = validBody && withinTargetLimit && !needsCanary && !receipt ? JSON.stringify(previewPayload) : null;
  const assessment = useApiResource({
    key: previewKey,
    debounceMs: 300,
    fetcher: async (signal) => (await api.post<{ preview: Preview }>("/api/commands/preview", previewPayload, { signal })).preview,
  });
  // Returning to the same body can leave the previous assessment cached until the new check lands.
  const preview = previewKey && !assessment.loading && !assessment.error ? assessment.data : null;
  const requiresReview = !allowDirectExecution || peer || preview?.requiresApproval;
  const elevated = preview && (preview.denylisted || ["high", "critical"].includes(preview.riskLevel));
  // Why this will wait for a reviewer. What the composer itself decided comes first (the caller asked, or may not
  // execute directly); otherwise it is the server's reason.
  const approvalReason = !requiresReview ? null : peer ? "requested" : !allowDirectExecution ? "no_execute_permission" : preview?.reason ?? null;
  const approvalReasonText = (reason: string) => labelOr(t, `commandsPage.approvalReason.${reason}`, reason);
  const policyDriven = approvalReason === "policy_always" || approvalReason === "risk_high" || approvalReason === "denylisted_command";
  const strictestTargets = (preview?.policy?.strictestTargetIds ?? []).flatMap(id => byId.get(id) ? [byId.get(id)!.name] : []);
  const ready = validBody && selected.length > 0 && !needsCanary && !!preview && !preview.refusal && (!save || !!templateName.trim()) && !submitting && !receipt;
  async function persistTemplate(snapshot: Template) {
    setSaving(true); setTemplateFailed(null);
    try { await api.post("/api/command-templates", snapshot); setTemplateSaved(true); }
    catch { setTemplateFailed(snapshot); }
    finally { setSaving(false); }
  }
  async function dispatch() {
    if (!ready) return;
    setSubmitting(true); setError("");
    const payload = { ...previewPayload, title: title.trim() || defaultTitle, reason: reason.trim() || undefined, submissionMode: "user" };
    try {
      const result = await api.post<{ command: Receipt }>("/api/commands", { ...payload, idempotencyKey: keyFor(JSON.stringify(payload)) });
      setReceipt(result.command); setConfirm(false);
      if (save) await persistTemplate({ name: templateName.trim(), description: description.trim() || undefined, command: body });
    } catch (cause) { setError(getErrorMessage(cause, t("serversPage.command.failed"))); }
    finally { setSubmitting(false); }
  }
  function resumeEditing(mode: "copy" | "blank") {
    settle();
    setReceipt(null);
    setTemplateSaved(false);
    setTemplateFailed(null);
    setSave(false);
    setTemplateName("");
    setDescription("");
    if (mode === "blank") {
      setCommand("");
      setTitle("");
      setReason("");
      setVariables({});
    }
    setOriginalText(mode === "copy" ? { command, title, reason } : { command: "", title: "", reason: "" });
  }

  if (receipt) return (
    <section data-card className="space-y-3 p-5" aria-live="polite">
      <ReceiptStatus key={receipt.id} initial={receipt} canReadRequests={canReadRequests} canReadTasks={canReadTasks} />
      {saving && <p>{t("common.loading")}</p>}
      {templateSaved && <Notice tone="success">{t("commandsPage.templateSaved")}</Notice>}
      {templateFailed && (
        <Notice tone="warning" action={{ label: t("commandsPage.retryTemplate"), onClick: () => void persistTemplate(templateFailed) }}>
          {t("commandsPage.templateFailed")}
        </Notice>
      )}
      <div className="flex flex-wrap gap-2">
        <ActionButton disabled={saving} variant="secondary" onClick={() => resumeEditing("copy")}>{t("commandsPage.revise")}</ActionButton>
        <ActionButton disabled={saving} variant="secondary" onClick={() => resumeEditing("blank")}>{t("commandsPage.new")}</ActionButton>
      </div>
    </section>
  );
  return <><form aria-label={t("serversPage.command.title")} className="space-y-4" onSubmit={e => { e.preventDefault(); if (!ready) return; if (elevated) { setError(""); setConfirm(true); } else void dispatch(); }}>
    <fieldset disabled={submitting} className="space-y-4">
    <section data-card className="space-y-3 p-4"><h2 className="ui-title-section">{t("commandsPage.targets")}</h2>
      {remoteTargets ? <ServerTargetPicker kind="command" selected={remote} onChange={rows => {
        setRemote(rows);
        const ids = new Set(rows.map(s => s.id));
        setSelected(prev => [...prev.filter(id => ids.delete(id)), ...ids]);
      }} /> : <LocalCommandTargets servers={servers} selected={selected} preselected={initial?.serverIds} setSelected={setSelected} canAddServers={canAddServers} />}
      {!emptyInventory && (!remoteTargets || !selected.length) && <p className="text-xs [overflow-wrap:anywhere]" role="status">{selected.length ? t("serversPage.command.selectedSummary", { count: selected.length, names: targets.map(s => s.name).join(t("common.listSeparator")) }) : t("serversPage.command.selectRequired")}</p>}
      {!withinTargetLimit && <Notice tone="warning">{t("commandsPage.tooManyTargets")}</Notice>}
    </section>
    {staged && <section data-card className="space-y-3 p-4" data-rollout-controls><h2 className="ui-title-section">{t("commandsPage.rollout")}</h2>
      <RolloutFields targets={targets} value={rollout} onChange={setRollout} canaryId={selected[0] ?? ""} canaryMissing={needsCanary}
        onCanary={id => { setConfirmedCanary(id); setSelected(prev => [id, ...prev.filter(other => other !== id)]); }} />
    </section>}
    <section data-card className="space-y-3 p-4"><h2 className="ui-title-section">{t("commandsPage.command")}</h2>
      <label className="ui-label grid gap-1">{t("serversPage.command.titleLabel")}<input className={UI_INPUT} maxLength={120} placeholder={defaultTitle} value={title} onChange={e => setTitle(e.target.value)} /></label>
      <label className="ui-label grid gap-1">{t("serversPage.command.bodyLabel")}<textarea className={`${UI_INPUT} font-mono`} rows={5} spellCheck={false} ref={editor} required maxLength={MAX_COMMAND_BODY_LENGTH} value={command} onChange={e => setCommand(e.target.value)} /></label>
      <EditorSnippetPicker editor={editor} onChange={setCommand} mode="immediate" canReadSavedSnippets={canReadSavedSnippets} osHint={homogeneousTargetOs(targets)} />
      <WindowsCommandHint os={homogeneousTargetOs(targets)} value={command} onChange={setCommand} />
      {names.map(n => <label key={n} className="ui-label grid gap-1">{n}<input className={UI_INPUT} required value={Object.hasOwn(variables, n) ? variables[n] : ""} onChange={e => setVariables({ ...variables, [n]: e.target.value })} /></label>)}
      {body.length > MAX_COMMAND_BODY_LENGTH && <Notice tone="danger">{t("snippetsPage.picker.tooLong")}</Notice>}
      <label className="ui-label grid gap-1">{t("serversPage.command.reasonLabel")}<input className={UI_INPUT} maxLength={500} placeholder={t("common.optional")} value={reason} onChange={e => setReason(e.target.value)} /></label>
    </section>
    <section data-card className="space-y-3 p-4"><h2 className="ui-title-section">{t("commandsPage.preview")}</h2>
      {initial?.reviewComment && <Notice tone="info" title={t("commandsPage.previousReview")}>
        <p className="whitespace-pre-wrap break-words">{initial.reviewComment}</p>
      </Notice>}
      {allowDirectExecution && <label className="flex items-center gap-2"><input type="checkbox" checked={peer} onChange={e => setPeer(e.target.checked)} />{t("commandsPage.peer")}</label>}
      <div aria-live="polite">{preview?.refusal ? <Notice tone="warning">{preview.refusal}</Notice> : preview ? <><Badge tone={elevated ? "danger" : "accent"}>{riskLabel(preview.riskLevel)}</Badge> <strong>{t(requiresReview ? "commandsPage.review" : "commandsPage.direct")}</strong>
        {approvalReason && <p className="text-sm text-[var(--text-secondary)]" data-approval-reason={approvalReason}>{approvalReasonText(approvalReason)}
          {/* Asked for by choice: without the tick this command would have run directly. */}
          {peer && preview.canBypassApproval ? <> {t("commandsPage.canBypass")}</> : null}
          {policyDriven && strictestTargets.length > 0 && strictestTargets.length < selected.length ? <> {t("commandsPage.strictestTargets", { names: strictestTargets.join(t("common.listSeparator")) })}</> : null}
          {policyDriven && canManagePolicy ? <> <Link href="/settings#approval-overrides" className="font-medium text-[var(--accent)] underline underline-offset-2">{t("commandsPage.approvalPolicyLink")}</Link></> : null}</p>}
        <ul className="list-inside list-disc text-sm">{preview.riskReasons.map(r => <li key={r}>{riskReason(r)}</li>)}</ul>{preview.denylisted && <Notice tone="danger">{t("commandsPage.denylisted")}</Notice>}
        {preview.policy?.overridden && <Notice tone="info" title={t("commandsPage.policyOverride")}>
          <p>{t("commandsPage.policyComparison", { platform: t(`commandsPage.policy.${preview.policy.platformPolicy}`), effective: t(`commandsPage.policy.${preview.effectivePolicy}`) })}</p>
          <ul>{preview.policy.matchedRules.map(rule => <li key={rule.id}>{t(`commandsPage.rule.${rule.scope}`)}{rule.serverTag && `: ${rule.serverTag}`}</li>)}</ul>
        </Notice>}
        {preview.policy?.degraded && <Notice tone="warning">{t("commandsPage.policyDegraded")}</Notice>}</>
        : assessment.error ? <Notice tone="warning" action={{ label: t("common.retry"), onClick: assessment.reload }}>{t("commandsPage.previewFailed")}</Notice> : <p>{t(needsCanary ? "commandsPage.chooseCanary" : !withinTargetLimit ? "commandsPage.tooManyTargets" : validBody ? "common.loading" : "commandsPage.previewHint")}</p>}</div>
    </section>
    <section data-card className="space-y-3 p-4"><h2 className="ui-title-section">{t("commandsPage.reuse")}</h2><label className="flex items-center gap-2"><input type="checkbox" checked={save} onChange={e => setSave(e.target.checked)} />{t("commandsPage.saveTemplate")}</label>
      {save && <><label className="ui-label grid gap-1">{t("commandsPage.templateName")}<input className={UI_INPUT} required maxLength={120} value={templateName} onChange={e => setTemplateName(e.target.value)} /></label>
        <label className="ui-label grid gap-1">{t("commandsPage.description")}<input className={UI_INPUT} maxLength={500} value={description} onChange={e => setDescription(e.target.value)} /></label></>}
    </section></fieldset>
    {error && !confirm && <Notice tone="danger">{error}</Notice>}
    <ActionButton type="submit" disabled={!ready}>{t(submitting ? "serversPage.command.submitting" : requiresReview ? "serversPage.command.submitApproval" : "serversPage.command.submitDirect")}</ActionButton>
  </form>
  {discardDialog}
  <ConfirmDialog open={confirm} title={t(requiresReview ? "commandsPage.confirmReview" : "serversPage.command.directConfirmTitle")} busy={submitting} closeOnBackdrop={false} error={error}
    description={<div className="space-y-2">{elevated && <Notice tone="danger">{t("commandsPage.elevated")}</Notice>}<p>{t("commandsPage.targetCount", { count: selected.length })}: {targets.map(s => s.name).join(t("common.listSeparator"))}</p><p>{reason}</p><pre className="max-h-52 overflow-auto whitespace-pre-wrap">{body}</pre></div>}
    onCancel={() => { if (!submitting) setConfirm(false); }} onConfirm={dispatch} cancelLabel={t("common.cancel")} confirmLabel={t(requiresReview ? "serversPage.command.submitApproval" : "serversPage.command.directConfirmAction")} /></>;
}
