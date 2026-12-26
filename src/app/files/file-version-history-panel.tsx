"use client";

import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { api, ApiError } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { isRecord } from "@/lib/type-guards";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDate } from "@/app/files/file-entry-utils";
import { formatBytes } from "@/lib/format/bytes";
import { ActionButton } from "@/components/action-button";
import { InlineLoading } from "@/components/ui-primitives";

import { RefreshCw } from "@/components/icons";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

import { versionNoteLabel } from "./version-note";
type VersionItem = {
  id: string;
  versionNumber: number;
  name: string;
  sizeBytes: number | string;
  checksumSha256: string;
  reason: "UPLOAD" | "EDIT" | "MANUAL" | "RESTORE_POINT";
  note: string | null;
  createdByName: string | null;
  createdAt: string;
};

type Props = {
  fileEntryId: string;
  canWrite: boolean;
  onNotify: (type: "success" | "error" | "info", message: string) => void;
  onRestored?: () => void;
};

function useVersionHistory({ fileEntryId, onNotify, onRestored }: Props) {
  const { t } = useI18n();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [pendingRestore, setPendingRestore] = useState<{
    id: string;
    versionNumber: number;
  } | null>(null);
  // Set when the current content could not be saved as a restore point: the
  // restore then needs a second, explicit confirmation.
  const [pendingUnsafeRestore, setPendingUnsafeRestore] = useState<{
    id: string;
    versionNumber: number;
    message: string;
  } | null>(null);
  // A new file or a refresh supersedes the previous read: its late answer never lands.
  const history = useApiResource({
    key: fileEntryId,
    fetcher: async (signal) => (await api.get<{ versions: VersionItem[] }>(
      `/api/files/${encodeURIComponent(fileEntryId)}/versions`, { signal },
    )).versions ?? [],
    onError: (error) => onNotify("error", getErrorMessage(error, t("fileVersionHistory.loadError"))),
  });
  const versions = history.data ?? [];
  const { loading, reload: load } = history;

  async function createManual() {
    setBusyId("manual");
    try {
      await api.post(`/api/files/${encodeURIComponent(fileEntryId)}/versions`, { note: note.trim() || null });
      clearIfUnchanged(setNote, note, "");
      onNotify("success", t("fileVersionHistory.snapshotCreated"));
      await load();
    } catch (error) {
      onNotify(
        "error",
        error instanceof Error
          ? error.message
          : t("fileVersionHistory.snapshotError"),
      );
    } finally {
      setBusyId(null);
    }
  }

  function requestRestore(versionId: string, versionNumber: number) {
    setPendingRestore({ id: versionId, versionNumber });
  }

  async function confirmRestore(withoutRestorePoint = false) {
    const pending = withoutRestorePoint ? pendingUnsafeRestore : pendingRestore;
    if (!pending || busyId) return;
    const { id: versionId } = pending;
    setBusyId(versionId);
    try {
      await api.post(
        `/api/files/${encodeURIComponent(fileEntryId)}/versions/${encodeURIComponent(versionId)}/restore${withoutRestorePoint ? "?allowWithoutRestorePoint=1" : ""}`,
      );
      setPendingRestore(null);
      setPendingUnsafeRestore(null);
      onNotify("success", t("fileVersionHistory.restoreSuccess"));
      await load();
      onRestored?.();
    } catch (error) {
      if (!withoutRestorePoint && error instanceof ApiError && error.status === 409
          && isRecord(error.body.details) && error.body.details.reason === "restore-point-unavailable") {
        // No snapshot of the current content could be saved: ask again,
        // saying the restore cannot be undone, instead of failing outright.
        setPendingRestore(null);
        setPendingUnsafeRestore({ ...pending, message: error.message });
        return;
      }
      if (error instanceof ApiError && error.status === 409) {
        setPendingRestore(null);
        setPendingUnsafeRestore(null);
        await load();
      }
      onNotify("error", getErrorMessage(error, t("fileVersionHistory.restoreError")));
    } finally {
      setBusyId(null);
    }
  }

  return {
    pendingRestore, setPendingRestore, pendingUnsafeRestore, setPendingUnsafeRestore, requestRestore, confirmRestore,
    busyId, load, note, setNote, createManual, loading, versions,
  };
}

export function FileVersionHistoryPanel(props: Props) {
  const { canWrite, fileEntryId } = props;
  const { t, locale } = useI18n();
  const {
    pendingRestore, setPendingRestore, pendingUnsafeRestore, setPendingUnsafeRestore, requestRestore, confirmRestore,
    busyId, load, note, setNote, createManual, loading, versions,
  } = useVersionHistory(props);

  function reasonLabel(reason: VersionItem["reason"]) {
    return t(`fileVersionHistory.reason.${reason}`);
  }

  return (
    <div>
      <ConfirmDialog
        open={pendingRestore !== null}
        title={t("fileVersionHistory.restoreTitle")}
        description={t("fileVersionHistory.restoreConfirm", { n: pendingRestore?.versionNumber ?? "" })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("fileVersionHistory.restoreConfirmBtn")}
        onCancel={() => setPendingRestore(null)}
        onConfirm={() => void confirmRestore()}
        busy={Boolean(pendingRestore && busyId === pendingRestore.id)}
      />
      <ConfirmDialog
        open={pendingUnsafeRestore !== null}
        title={t("fileVersionHistory.restoreWithoutSnapshotTitle")}
        description={pendingUnsafeRestore?.message}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("fileVersionHistory.restoreWithoutSnapshotBtn")}
        onCancel={() => setPendingUnsafeRestore(null)}
        onConfirm={() => void confirmRestore(true)}
        busy={Boolean(pendingUnsafeRestore && busyId === pendingUnsafeRestore.id)}
      />

      <div className="flex items-center justify-between gap-3">
        <h3 className="ui-title-group">
          {t("fileVersionHistory.title")}
        </h3>
        <ActionButton
          size="xs"
          variant="secondary"
          icon={<RefreshCw aria-hidden />}
          onClick={() => void load()}
        >
          {t("fileVersionHistory.refresh")}
        </ActionButton>
      </div>
      <p className="mt-1 text-xs text-[var(--text-muted)]">
        {t("fileVersionHistory.description")}
      </p>

      {canWrite ? (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            aria-label={t("fileVersionHistory.notePlaceholder")}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t("fileVersionHistory.notePlaceholder")}
            className={cn(UI_INPUT, "min-w-0 flex-1 text-xs")}
          />
          <ActionButton variant="outline"
            disabled={busyId === "manual"}
            onClick={() => void createManual()}
            data-tone="accent">
            {busyId === "manual"
              ? t("fileVersionHistory.snapshotPending")
              : t("fileVersionHistory.snapshotNow")}
          </ActionButton>
        </div>
      ) : null}

      <div className="mt-3 space-y-2">
        {loading ? (
          <InlineLoading label={t("fileVersionHistory.loading")} />
        ) : versions.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-[var(--border)] px-3 py-4 text-xs text-[var(--text-muted)]">
            {t("fileVersionHistory.empty")}
          </p>
        ) : (
          versions.map((v) => (
            <div
              key={v.id}
              data-tile className="px-3 py-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-[var(--text-primary)]">
                    v{v.versionNumber} · {reasonLabel(v.reason)}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                    {formatDate(v.createdAt, locale)} · {formatBytes(v.sizeBytes)}
                    {v.createdByName ? ` · ${v.createdByName}` : ""}
                  </p>
                  {v.note ? (
                    <p className="mt-1 text-xs text-[var(--text-secondary)]">
                      {versionNoteLabel(v.note, t)}
                    </p>
                  ) : null}
                  <p className="mt-1 truncate font-mono text-xs text-[var(--text-muted)]">
                    sha256:{v.checksumSha256.slice(0, 16)}…
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <a
                    href={`/api/files/${encodeURIComponent(fileEntryId)}/versions/${encodeURIComponent(v.id)}/download`}
                    data-action-button=""
                    data-variant="secondary"
                    data-size="xs"
                  >
                    {t("fileVersionHistory.download")}
                  </a>
                  {canWrite ? (
                    <ActionButton
                      size="xs"
                      variant="warning"
                      loading={busyId === v.id}
                      onClick={() => requestRestore(v.id, v.versionNumber)}
                    >
                      {busyId === v.id
                        ? t("fileVersionHistory.restorePending")
                        : t("fileVersionHistory.restore")}
                    </ActionButton>
                  ) : null}
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
