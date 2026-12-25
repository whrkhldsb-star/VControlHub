"use client";

import { useState, type RefObject } from "react";
import { ActionButton } from "@/components/action-button";
import { copyText } from "@/lib/ui/clipboard";
import { UI_INPUT } from "@/lib/ui/classes";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { type Container, getContainerName } from "./docker-helpers";
import type { PendingDisruption } from "./use-docker-page";

export function DockerRemovalDialog({
  pendingRemoval, error,
  t,
  busyContainers,
  removeCancelButtonRef,
  closeRemovalDialog,
  confirmRemoval,
}: {
  pendingRemoval: Container | null; error: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  busyContainers: ReadonlySet<string>;
  removeCancelButtonRef: RefObject<HTMLButtonElement | null>;
  closeRemovalDialog: () => void;
  confirmRemoval: () => Promise<void>;
}) {
  if (!pendingRemoval) return null;
  return (
    <ConfirmDialog
      open
      title={t("dockerPage.removeDialog.title")}
      description={t("dockerPage.removeDialog.confirm", { name: getContainerName(t, pendingRemoval) })}
      cancelLabel={t("dockerPage.removeDialog.cancel")}
      confirmLabel={t("dockerPage.removeDialog.confirmBtn")}
      onCancel={closeRemovalDialog}
      onConfirm={confirmRemoval}
      error={error}
      busy={busyContainers.has(pendingRemoval.Id)}
      closeOnBackdrop={false}
      cancelButtonRef={removeCancelButtonRef}
    />
  );
}

/**
 * Confirmation for the actions that interrupt a running service: stop and restart of a container, and stop,
 * restart and "up" of a Compose project. For VControlHub's own containers on the hub host the name has to be
 * typed first — one stray click there takes the console away from everyone.
 */
export function DockerDisruptionDialog({
  pending, error, t, busy, onCancel, onConfirm,
}: {
  pending: PendingDisruption | null; error: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  if (!pending) return null;
  const name = pending.kind === "container" ? getContainerName(t, pending.container) : pending.project;
  // Remounted per target, so a name typed for one container never unlocks the next.
  return <DisruptionConfirm key={`${pending.kind}:${name}:${pending.action}:${pending.typed}`} pending={pending} name={name} error={error} t={t} busy={busy} onCancel={onCancel} onConfirm={onConfirm} />;
}

function DisruptionConfirm({
  pending, name, error, t, busy, onCancel, onConfirm,
}: {
  pending: PendingDisruption; name: string; error: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typedName, setTypedName] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const actionLabel = t(pending.kind === "container" ? `dockerPage.action.${pending.action}` : `dockerPage.project.${pending.action}`);
  return (
    <ConfirmDialog
      open
      title={t(pending.kind === "container" ? "dockerPage.confirm.containerTitle" : "dockerPage.confirm.projectTitle", { action: actionLabel, name })}
      confirmVariant={pending.typed || pending.action === "remove" || pending.action === "down" ? "danger-solid" : "warning"}
      description={<>
        <span className="block">{t(`dockerPage.confirm.${pending.kind}.${pending.action}`, { name })}</span>
        {pending.typed ? (
          <span className="mt-3 block">
            <strong className="block font-semibold text-[var(--danger)]">{t("dockerPage.controlPlane.confirmWarning")}</strong>
            <label className="ui-label mt-2 block" htmlFor="docker-self-confirm">{t("dockerPage.controlPlane.typeName", { name })}</label>
            <input
              id="docker-self-confirm"
              className={UI_INPUT}
              value={typedName}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => { setTypedName(event.target.value); setMismatch(false); }}
            />
          </span>
        ) : null}
      </>}
      cancelLabel={t("common.cancel")}
      confirmLabel={t("dockerPage.confirm.button", { action: actionLabel })}
      onCancel={() => { if (!busy) onCancel(); }}
      onConfirm={() => {
        if (pending.typed && typedName.trim() !== name) { setMismatch(true); return; }
        return onConfirm();
      }}
      error={mismatch ? t("dockerPage.controlPlane.typeMismatch", { name }) : error}
      busy={busy}
      closeOnBackdrop={false}
    />
  );
}

export function DockerLogsDialog({
  logsId, name, tail, fetchLogs,
  logs,
  t,
  logsCloseButtonRef,
  closeLogsDialog,
}: {
  logsId: string | null; name?: string; tail: number; fetchLogs: (id: string, tail: number) => Promise<void>;
  logs: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  logsCloseButtonRef: RefObject<HTMLButtonElement | null>;
  closeLogsDialog: () => void;
}) {
  if (!logsId) return null;
  return (
    <Dialog
      open
      size="xl"
      placement="sheet"
      onClose={closeLogsDialog}
      title={t("dockerPage.logsDialog.title", { id: name ?? logsId.slice(0, 12) })}
      closeLabel={t("dockerPage.logsDialog.closeAria")}
      closeButtonRef={logsCloseButtonRef}
      initialFocusRef={logsCloseButtonRef}
      bodyClassName="flex flex-col gap-3 sm:max-h-[70vh]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <label className="ui-label">{t("dockerPage.logsDialog.tail")} <select className={UI_INPUT} value={tail} onChange={e => void fetchLogs(logsId, Number(e.target.value))}>{[50, 200, 500].map(n => <option key={n}>{n}</option>)}</select></label>
        <ActionButton size="sm" variant="secondary" onClick={() => void fetchLogs(logsId, tail)}>{t("common.refresh")}</ActionButton>
        <ActionButton size="sm" variant="secondary" disabled={!logs} onClick={() => void copyText(logs)}>{t("dockerPage.logsDialog.copy")}</ActionButton>
      </div>
      <pre data-inset className="min-h-40 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-xs text-[var(--text-secondary)]">{logs}</pre>
    </Dialog>
  );
}
