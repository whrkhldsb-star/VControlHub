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
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { useI18n } from "@/lib/i18n/use-locale";
import { copyText } from "@/lib/ui/clipboard";
import { commandRequestHref, directCommandHref } from "@/lib/ui/deep-links";
import { COMMAND_STATUS_TONE, CommandTargetResults, type CommandTargetDetail } from "./command-target-results";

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
  // Of several servers some failed: the obvious next step is to run it again there, not on the ones that went well.
  const failed = detail?.targets.filter((target) => target.status === "FAILED").length ?? 0;
  const failedTargets = !inFlight && detail && failed < detail.targets.length ? failed : 0;
  const showCancel = Boolean(canCancel && detail && CANCELLABLE_STATUSES.has(detail.status));

  return (
    <Dialog
      size="2xl"
      open={open}
      onClose={onClose}
      title={detail?.title ? localizeRequestTitle(detail.title, t) : t("operationTasksPage.commandDialog.title")}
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
              {cancelling ? t("operationTasksPage.task.cancelling") : t(detail?.status === "PENDING_APPROVAL" ? "operationTasksPage.task.withdraw" : "operationTasksPage.task.stopCommand")}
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
          {showApprovalLink ? (
            <ButtonLink href={commandRequestHref(commandRequestId)} variant="secondary">
              {t("operationTasksPage.task.openApproval")}
            </ButtonLink>
          ) : null}
          {canRerun ? (
            <ButtonLink href={directCommandHref({ fromRequestId: commandRequestId })} variant={inFlight || failedTargets ? "secondary" : "primary"}>
              {t("operationTasksPage.task.rerun")}
            </ButtonLink>
          ) : null}
          {canRerun && failedTargets ? (
            <ButtonLink href={directCommandHref({ fromRequestId: commandRequestId, onlyFailed: true })} variant="primary">
              {t("operationTasksPage.task.rerunFailed", { count: failedTargets })}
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
            <CommandTargetResults targets={detail.targets} canaryFirst={detail.canaryFirst} commandHidden={detail.commandHidden} />
            <CommandIdentifiers key={detail.id} detail={detail} />
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
