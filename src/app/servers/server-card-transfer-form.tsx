"use client";

import { useImperativeHandle, useState, type Ref } from "react";
import { useRouter } from "next/navigation";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { FormField, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { readTeamDirectory, type TeamDirectoryEntry } from "@/lib/hooks/use-team-directory";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";

/** What the dry run of `GET /api/servers/:id/transfer` says would block the move. */
export type TransferPreview = {
  serverId: string;
  teamId: string | null;
  blockers: Array<{ kind: string; count: number }>;
  sshKeyBound: boolean;
  gatewayActive: boolean;
  lostFileReceipts: number;
};

/** Where each kind of the old customer's work is resolved; a kind without a page is explained in words only. */
export const TRANSFER_BLOCKER_HREF: Record<string, string> = {
  shares: "/shares",
  imageUploads: "/image-bed",
  scheduledTasks: "/scheduled-tasks",
  alertRules: "/alert-rules",
  playbooks: "/playbooks",
  syncJobs: "/files/sync",
  unfinishedCommands: "/requests",
  unfinishedAgentJobs: "/operation-tasks",
  unfinishedDownloads: "/downloads",
};

/** Whether anything the panel can list still blocks the move (a lost receipt is resolved by its confirmation). */
export function transferBlocked(preview: TransferPreview | null): boolean {
  return Boolean(preview && (preview.blockers.length > 0 || preview.sshKeyBound || preview.gatewayActive));
}

/** Opened from the server's "⋯" menu: the menu item calls `open`, which loads the customers and checks what blocks the move. */
export type TransferFormHandle = { open(): void };

/** Platform administrators move a server, with its storage and history, to another customer. */
export function ServerCardTransferForm({ ref, serverId, serverName, currentTeamId }: {
  ref: Ref<TransferFormHandle>;
  serverId: string;
  serverName: string;
  currentTeamId: string | null;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const { addToast } = useToast();
  const [customers, setCustomers] = useState<TeamDirectoryEntry[] | null>(null);
  const [targetId, setTargetId] = useState("");
  const [fileAgentStopped, setFileAgentStopped] = useState(false);
  const [credentialsRotated, setCredentialsRotated] = useState(false);
  const [busy, setBusy] = useState(false);
  // The dry run: what blocks the move, read when the panel opens and again on request.
  const [preview, setPreview] = useState<TransferPreview | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  // The server moved after this page was rendered (the transfer was refused as stale, or the dry run said so).
  const [stale, setStale] = useState(false);

  async function check() {
    setChecking(true);
    try {
      const result = await api.get<TransferPreview>(`/api/servers/${encodeURIComponent(serverId)}/transfer`);
      setPreview(result);
      setPreviewFailed(false);
      if ((result.teamId ?? null) !== (currentTeamId ?? null)) setStale(true);
    } catch {
      // The transfer itself still checks everything; the panel just cannot list it beforehand.
      setPreview(null);
      setPreviewFailed(true);
    } finally {
      setChecking(false);
    }
  }

  async function open() {
    setCredentialsRotated(false);
    setFileAgentStopped(false);
    setTargetId("");
    setStale(false);
    setBusy(true);
    try {
      const [data] = await Promise.all([readTeamDirectory(), check()]);
      setCustomers(data.teams.filter((customer) => customer.id !== currentTeamId));
    } catch (error) {
      addToast("error", getErrorMessage(error, t("serverCardActions.transfer.loadFailed")));
    } finally {
      setBusy(false);
    }
  }
  useImperativeHandle(ref, () => ({ open: () => void open() }));

  async function transfer() {
    const target = customers?.find((customer) => customer.id === targetId);
    if (!target || !credentialsRotated) return;
    setBusy(true);
    try {
      await api.post(`/api/servers/${encodeURIComponent(serverId)}/transfer`, {
        teamId: target.id,
        previousTeamId: currentTeamId,
        credentialsRotated,
        // The confirmation clears the old Agent's pending writes: sent where a lost receipt was found, or
        // where the dry run could not say (the operator ticked it knowing that).
        fileAgentStopped: fileAgentStopped && (previewFailed || (preview?.lostFileReceipts ?? 0) > 0),
      });
      addToast("success", t("serverCardActions.transfer.done", { server: serverName, customer: target.name }));
      setCustomers(null);
      router.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setStale(true);
      addToast("error", getErrorMessage(error, t("serverCardActions.transfer.failed")));
      // What blocked it may have changed: list it again.
      void check();
    } finally {
      setBusy(false);
    }
  }

  if (!customers) return null;
  const blocked = transferBlocked(preview);
  const lostReceipts = preview?.lostFileReceipts ?? 0;
  return (
    <div data-inset="" className="space-y-2 p-3" data-testid="server-transfer-panel">
      {stale ? (
        <Notice tone="warning" compact data-testid="server-transfer-stale">
          <p>{t("serverCardActions.transfer.stale")}</p>
          <ActionButton size="sm" variant="secondary" className="mt-2" onClick={() => router.refresh()}>
            {t("serverCardActions.transfer.reload")}
          </ActionButton>
        </Notice>
      ) : null}
      {checking && !preview ? <p className="text-xs text-[var(--text-muted)]">{t("serverCardActions.transfer.checking")}</p> : null}
      {previewFailed ? (
        <Notice tone="warning" compact data-testid="server-transfer-preview-failed">
          <p>{t("serverCardActions.transfer.previewFailed")}</p>
          <ActionButton size="xs" variant="secondary" className="mt-2" loading={checking} onClick={() => void check()}>
            {t("serverCardActions.transfer.retryPreview")}
          </ActionButton>
        </Notice>
      ) : null}
      {preview && !blocked && lostReceipts === 0 ? (
        <Notice tone="success" compact data-testid="server-transfer-ready">{t("serverCardActions.transfer.ready")}</Notice>
      ) : null}
      {preview && (blocked || lostReceipts > 0) ? (
        <Notice tone="warning" compact title={t("serverCardActions.transfer.blockedTitle")} data-testid="server-transfer-blockers">
          <ul className="mt-1 space-y-1">
            {preview.sshKeyBound ? <li data-blocker="sshKeyBound">{t("serverCardActions.transfer.blocker.sshKeyBound")}</li> : null}
            {preview.gatewayActive ? <li data-blocker="gatewayActive">{t("serverCardActions.transfer.blocker.gatewayActive")}</li> : null}
            {preview.blockers.map((blocker) => {
              const href = TRANSFER_BLOCKER_HREF[blocker.kind];
              return (
                <li key={blocker.kind} data-blocker={blocker.kind} className="flex flex-wrap items-center gap-2">
                  <span>{t(`serverCardActions.transfer.blocker.${blocker.kind}`, { count: blocker.count })}</span>
                  {href ? <ButtonLink href={href} size="xs" variant="ghost">{t("serverCardActions.transfer.resolve")}</ButtonLink> : null}
                </li>
              );
            })}
            {lostReceipts > 0 ? <li data-blocker="lostFileReceipts">{t("serverCardActions.transfer.blocker.lostFileReceipts", { count: lostReceipts })}</li> : null}
          </ul>
          <ActionButton size="xs" variant="secondary" className="mt-2" loading={checking} onClick={() => void check()}>
            {t("serverCardActions.transfer.recheck")}
          </ActionButton>
        </Notice>
      ) : null}
      <FormField label={t("serverCardActions.transfer.target")} htmlFor={`transfer-${serverId}`} hint={t("serverCardActions.transfer.hint")}>
        <select id={`transfer-${serverId}`} className={UI_INPUT} value={targetId} onChange={(event) => setTargetId(event.target.value)}>
          <option value="">{t("serverCardActions.transfer.choose")}</option>
          {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
        </select>
      </FormField>
      <label className="flex items-start gap-2" htmlFor={`credentials-rotated-${serverId}`}>
        <input id={`credentials-rotated-${serverId}`} type="checkbox" checked={credentialsRotated}
          onChange={event => setCredentialsRotated(event.target.checked)} />
        {t("serverCardActions.transfer.credentialsRotated")}
      </label>
      {/*
        Destructive (it drops the old Agent's pending writes): offered where such a receipt was found. Also
        where the dry run failed: it could not say whether there is one, and a transfer refused for a lost
        receipt had no way forward while the confirmation stayed hidden. Required only where one was found.
      */}
      {lostReceipts > 0 || previewFailed ? (
        <div className="space-y-1">
          <label className="flex items-start gap-2" htmlFor={`file-agent-stopped-${serverId}`}>
            <input id={`file-agent-stopped-${serverId}`} type="checkbox" checked={fileAgentStopped}
              onChange={event => setFileAgentStopped(event.target.checked)} />
            {t("serverCardActions.transfer.fileAgentStopped")}
          </label>
          {previewFailed ? (
            <p className="text-xs text-[var(--text-muted)]" data-testid="server-transfer-agent-fallback-hint">
              {t("serverCardActions.transfer.fileAgentStoppedUnknown")}
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="flex gap-2">
        <ActionButton variant="primary" size="sm" onClick={() => void transfer()}
          disabled={busy || stale || blocked || !targetId || !credentialsRotated || (lostReceipts > 0 && !fileAgentStopped)}>
          {t("serverCardActions.transfer.confirm")}
        </ActionButton>
        <ActionButton variant="ghost" size="sm" onClick={() => setCustomers(null)} disabled={busy}>
          {t("serverCardActions.transfer.cancel")}
        </ActionButton>
      </div>
    </div>
  );
}
