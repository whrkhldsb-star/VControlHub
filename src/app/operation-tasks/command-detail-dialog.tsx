"use client";

import { useEffect, useRef, useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { RefreshCw } from "@/components/icons";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Badge, InlineLoading, Notice } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { getErrorMessage } from "@/lib/http/error-message";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import { copyText } from "@/lib/ui/clipboard";
import { commandRequestHref, directCommandHref } from "@/lib/ui/deep-links";

type CommandTargetDetail = {
  id: string;
  serverId?: string;
  dispatchOrder?: number;
  status: string;
  skipReason?: string | null;
  outcomeUnknown?: boolean;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  server?: { id: string; name: string; host?: string | null } | null;
};

type CommandDetailPayload = {
  id: string;
  title: string;
  command: string;
  commandHidden?: boolean;
  reason?: string | null;
  status: string;
  riskLevel?: string | null;
  origin?: string | null;
  canaryFirst?: boolean;
  maxConcurrency?: number;
  stopOnFailure?: boolean;
  haltReason?: string | null;
  haltedAt?: string | null;
  requester?: { username: string; displayName: string | null } | null;
  /** The API token it was filed with: its name and the hint the token page shows. */
  apiToken?: { name: string; hint: string } | null;
  targets: CommandTargetDetail[];
};

const COMMAND_STATUS_TONE: Record<string, StatusTone> = {
  PENDING_APPROVAL: "warning",
  APPROVED: "accent",
  RUNNING: "accent",
  CANCELLING: "warning",
  COMPLETED: "success",
  FAILED: "danger",
  REJECTED: "danger",
  CANCELLED: "neutral",
};

const RISK_TONE: Record<string, StatusTone> = {
  low: "success",
  medium: "info",
  high: "warning",
  critical: "danger",
};

const CANCELLABLE_STATUSES = new Set(["PENDING_APPROVAL", "APPROVED", "RUNNING"]);

type CommandDetailDialogProps = {
  commandRequestId: string | null;
  open: boolean;
  onClose: () => void;
  canCreateCommands: boolean;
  canCancel?: boolean;
  canReadAudit?: boolean;
  onOpenAuditChain?: (commandRequestId: string) => void;
  onCancelled?: () => void;
  /** The link to the request's approval card; off where the dialog is opened from that card. */
  showApprovalLink?: boolean;
};

const IN_FLIGHT_STATUSES = new Set(["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"]);
/** While the command has not finished, its output is read again this often (the dialog is open, so someone waits). */
const IN_FLIGHT_POLL_MS = 4_000;

function CommandIdentifiers({ detail }: { detail: CommandDetailPayload }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState<boolean | null>(null);
  const codes = JSON.stringify({
    commandRequestId: detail.id,
    status: detail.status,
    riskLevel: detail.riskLevel,
    origin: detail.origin,
    haltReason: detail.haltReason ?? undefined,
    targets: detail.targets.map(target => ({
      targetId: target.id, serverId: target.server?.id ?? target.serverId,
      status: target.status, skipReason: target.skipReason ?? undefined,
    })),
  }, null, 2);
  return (
    <Disclosure variant="inset" title={t("operationTasksPage.commandDialog.identifiers")}>
      <pre className="whitespace-pre-wrap break-all font-mono text-xs">{codes}</pre>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <ActionButton variant="secondary" size="sm" onClick={async () => setCopied(await copyText(codes))}>
          {t("operationTasksPage.commandDialog.copy")}
        </ActionButton>
        <span role="status" className="text-xs">
          {copied !== null && t(copied ? "operationTasksPage.commandDialog.copied" : "operationTasksPage.commandDialog.copyFailed")}
        </span>
      </div>
    </Disclosure>
  );
}

export function CommandDetailDialog({
  commandRequestId,
  open,
  onClose,
  canCreateCommands,
  canCancel = false,
  canReadAudit = false,
  onOpenAuditChain,
  onCancelled,
  showApprovalLink = true,
}: CommandDetailDialogProps) {
  const { t } = useI18n();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const activeCommandIdRef = useRef<string | null>(open ? commandRequestId : null);
  useEffect(() => {
    activeCommandIdRef.current = open ? commandRequestId : null;
  }, [open, commandRequestId]);

  // Another command starts empty: the one inspected before must not show under this one's id.
  const detailKey = open && commandRequestId ? commandRequestId : null;
  const read = useApiResource<CommandDetailPayload | null>({
    key: detailKey,
    fetcher: async (signal) => (await api.get<{ command: CommandDetailPayload }>(
      `/api/commands/${encodeURIComponent(commandRequestId ?? "")}`,
      { signal },
    )).command ?? null,
    errorFallback: t("operationTasksPage.commandDialog.loadError"),
  });
  const { data: detail, loading, reload: load } = read;
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [shownKey, setShownKey] = useState(detailKey);
  if (shownKey !== detailKey) {
    setShownKey(detailKey);
    setCancelling(false);
    setCancelError(null);
  }
  const error = cancelError ?? read.error;
  const refresh = () => {
    setCancelError(null);
    void load();
  };

  // Follow a command that is still waiting or running: the output appears without pressing refresh. It stops by
  // itself once the command is terminal, when the dialog closes, and while the tab is hidden.
  const inFlight = Boolean(open && detail && IN_FLIGHT_STATUSES.has(detail.status));
  useVisibilityInterval(() => { if (!loading) void load(); }, inFlight ? IN_FLIGHT_POLL_MS : null);

  const handleCancel = async () => {
    if (!commandRequestId || cancelling) return;
    const targetId = commandRequestId;
    setCancelling(true);
    setCancelError(null);
    try {
      await api.patch("/api/commands", { action: "cancel", commandRequestId: targetId });
      onCancelled?.();
      if (activeCommandIdRef.current === targetId) {
        await load();
      }
    } catch (err) {
      if (activeCommandIdRef.current === targetId) {
        setCancelError(getErrorMessage(err, t("operationTasksPage.task.cancelFailed")));
      }
    } finally {
      if (activeCommandIdRef.current === targetId) {
        setCancelling(false);
      }
    }
  };

  if (!open || !commandRequestId) return null;

  const canRerun = Boolean(canCreateCommands && detail && !detail.commandHidden && detail.command);
  const showCancel = Boolean(canCancel && detail && CANCELLABLE_STATUSES.has(detail.status));

  return (
    <Dialog
      size="2xl"
      open={open}
      onClose={onClose}
      title={detail?.title || t("operationTasksPage.commandDialog.title")}
      closeLabel={t("jobEventsDialog.closeAria")}
      closeButtonRef={closeButtonRef}
      initialFocusRef={closeButtonRef}
      footer={
        <>
          <ActionButton
            variant="secondary"
            icon={<RefreshCw aria-hidden />}
            onClick={refresh}
            disabled={loading}
          >
            {t("jobEventsDialog.refresh")}
          </ActionButton>
          {showCancel ? (
            <ActionButton
              variant="danger"
              onClick={() => void handleCancel()}
              disabled={cancelling}
            >
              {cancelling ? t("operationTasksPage.task.cancelling") : t("operationTasksPage.task.cancel")}
            </ActionButton>
          ) : null}
          {canReadAudit && onOpenAuditChain ? (
            <ActionButton
              variant="secondary"
              onClick={() => onOpenAuditChain(commandRequestId)}
            >
              {t("operationTasksPage.task.auditChain")}
            </ActionButton>
          ) : null}
          {canRerun ? (
            <ButtonLink href={directCommandHref({ fromRequestId: commandRequestId })} variant="secondary">
              {t("operationTasksPage.task.rerun")}
            </ButtonLink>
          ) : null}
          {showApprovalLink ? (
            <ButtonLink href={commandRequestHref(commandRequestId)} variant="primary">
              {t("operationTasksPage.task.openApproval")}
            </ButtonLink>
          ) : null}
        </>
      }
    >
      <div className="space-y-4" aria-busy={loading}>
        {error ? <Notice tone="danger" compact>{error}</Notice> : null}
        {loading && !detail ? (
          <InlineLoading label={t("operationTasksPage.commandDialog.loading")} />
        ) : null}
        {detail ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone={COMMAND_STATUS_TONE[detail.status] ?? "neutral"}>
                {getDomainStatusLabel(t, detail.status)}
              </StatusBadge>
              {detail.riskLevel ? (
                <StatusBadge tone={RISK_TONE[detail.riskLevel] ?? "neutral"}>
                  {t("requestsPage.card.risk", { risk: t(`requestsPage.risk.${detail.riskLevel}`) })}
                </StatusBadge>
              ) : null}
              {detail.origin ? <Badge>{t(`requestsPage.origin.${detail.origin}`)}</Badge> : null}
              {detail.canaryFirst ? (
                <Badge tone="accent">{t("operationTasksPage.commandDialog.rolloutCanary")}</Badge>
              ) : null}
              {typeof detail.maxConcurrency === "number" && detail.targets.length > 1 ? (
                <Badge>{t("operationTasksPage.commandDialog.rolloutConcurrency", { count: detail.maxConcurrency })}</Badge>
              ) : null}
              {detail.stopOnFailure ? (
                <Badge tone="warning">{t("operationTasksPage.commandDialog.rolloutStopOnFailure")}</Badge>
              ) : null}
            </div>
            {detail.requester ? (
              <p className="text-xs text-[var(--text-muted)]" data-requester>
                {t("requestsPage.card.requester")}{detail.requester.displayName || detail.requester.username}
                {detail.apiToken ? <> · {t("requestsPage.card.viaToken", { name: detail.apiToken.name, hint: detail.apiToken.hint })}</> : null}
              </p>
            ) : null}
            {detail.haltReason ? (
              <Notice tone="warning" compact>
                {t("operationTasksPage.commandDialog.halted", { reason: t(`requestsPage.halt.${detail.haltReason}`) })}
              </Notice>
            ) : null}
            <div>
              <div className="mb-1 text-xs font-medium text-[var(--text-muted)]">
                {t("operationTasksPage.commandDialog.commandLabel")}
              </div>
              {detail.commandHidden ? (
                <Notice tone="info" compact>{t("operationTasksPage.commandDialog.commandHidden")}</Notice>
              ) : (
                <pre
                  tabIndex={0}
                  aria-label={t("operationTasksPage.commandDialog.commandLabel")}
                  data-inset
                  className="max-h-40 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
                >
                  {detail.command}
                </pre>
              )}
            </div>
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-muted)]">
                <span>{t("operationTasksPage.commandDialog.targets")}</span>
                <Badge>{detail.targets.length}</Badge>
              </div>
              {detail.targets.map((target, index) => {
                const label = target.server?.name || t("requestsPage.card.targetNumber", { number: index + 1 });
                const hasOutput = Boolean(target.stdout || target.stderr);
                const order = typeof target.dispatchOrder === "number" ? target.dispatchOrder : index;
                const isCanary = Boolean(detail.canaryFirst && order === 0);
                const isSkipped = target.status === "CANCELLED" && Boolean(target.skipReason);
                return (
                  <div key={target.id} data-inset className="space-y-2 px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium text-[var(--text-primary)]">{label}</span>
                        {isCanary ? (
                          <Badge tone="accent">{t("operationTasksPage.commandDialog.rolloutCanary")}</Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {target.exitCode !== null && target.exitCode !== undefined ? (
                          <Badge>{t("operationTasksPage.commandDialog.exitCode", { code: target.exitCode })}</Badge>
                        ) : null}
                        {isSkipped && target.skipReason ? (
                          <StatusBadge tone="warning">
                            {t("operationTasksPage.commandDialog.targetSkipped", { reason: t(`requestsPage.halt.${target.skipReason}`) })}
                          </StatusBadge>
                        ) : (
                          <StatusBadge tone={COMMAND_STATUS_TONE[target.status] ?? "neutral"}>
                            {getDomainStatusLabel(t, target.status)}
                          </StatusBadge>
                        )}
                        {target.outcomeUnknown ? (
                          <StatusBadge tone="danger">
                            {t("operationTasksPage.commandDialog.targetOutcomeUnknown")}
                          </StatusBadge>
                        ) : null}
                      </div>
                    </div>
                    {!detail.commandHidden ? (
                      hasOutput ? (
                        <div className="space-y-2">
                          {target.stdout ? (
                            <div>
                              <div className="mb-1 text-[11px] font-medium text-[var(--text-muted)]">
                                {t("operationTasksPage.commandDialog.stdout")}
                              </div>
                              <pre
                                tabIndex={0}
                                aria-label={`${label} ${t("operationTasksPage.commandDialog.stdout")}`}
                                className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--surface)] px-2.5 py-2 font-mono text-xs text-[var(--text-secondary)]"
                              >
                                {target.stdout}
                              </pre>
                            </div>
                          ) : null}
                          {target.stderr ? (
                            <div>
                              <div className="mb-1 text-[11px] font-medium text-[var(--danger)]">
                                {t("operationTasksPage.commandDialog.stderr")}
                              </div>
                              <pre
                                tabIndex={0}
                                aria-label={`${label} ${t("operationTasksPage.commandDialog.stderr")}`}
                                className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--surface)] px-2.5 py-2 font-mono text-xs text-[var(--danger)]"
                              >
                                {target.stderr}
                              </pre>
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <p className="text-xs text-[var(--text-muted)]">
                          {t("operationTasksPage.commandDialog.noOutput")}
                        </p>
                      )
                    ) : null}
                  </div>
                );
              })}
            </div>
            <CommandIdentifiers key={detail.id} detail={detail} />
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
