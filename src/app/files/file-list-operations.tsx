import { useState, useTransition, type DragEvent } from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { IconArchive } from "@/components/nav-icons";
import { useToast } from "@/components/toast-provider";
import { getErrorMessage } from "@/lib/http/error-message";
import { Dialog } from "@/components/ui/dialog";
import { FormField } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { ARCHIVE_NAME_MAX_LENGTH, MAX_OPERATION_ENTRIES } from "@/lib/files/operation-limits";
import {
  isValidArchiveName,
  entryCanWrite,
} from "./file-list-model";
import { useBatchCompress } from "./use-file-batch-operations";
import { submitFileOperation } from "./file-operation-controls";
import { randomId } from "@/lib/ui/random-id";
import type { FileListClientProps, FileListSelection } from "./use-file-list-selection";

export function useFileListOperations(props: FileListClientProps, model: FileListSelection) {
  const { t } = useI18n();
  const router = useRouter();
  const { addToast: showToast } = useToast();
  const { currentPath, nodeIdFilter, onRefresh, canEditLocalFiles } = props;
  const { selection, knownFiles, currentSelectionScopeKey, selectionSummary } = model;
  const { clearSelection, setSelectedIds, setSelectedScopeKey } = selection;
  const { effectiveSelectedIds, effectiveSelectedIdSet, selectedCount } = selectionSummary;
  const [isPending, startTransition] = useTransition();
  const [dropMove, setDropMove] = useState<{ ids: string[]; path: string; requestId: string } | null>(null);
  /** The name in the archive dialog; null while it is closed. */
  const [archiveName, setArchiveName] = useState<string | null>(null);

  const handleBatchCompress = useBatchCompress({
    effectiveSelectedIds,
    files: knownFiles,
    router,
    clearSelection,
    onRefresh,
    // Only a node's own view has a node path; the all-locations path is virtual.
    currentPath: nodeIdFilter ? currentPath : undefined,
    currentSelectionScopeKey,
    showToast,
    t,
    setCompressing: selection.setCompressing,
    setSelectedIds,
    setSelectedScopeKey,
    startTransition,
  });

  function onDragStartCapture(event: DragEvent<HTMLDivElement>) {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-file-entry-id]");
    if (!row?.dataset.fileEntryId || isPending) { event.preventDefault(); return; }
    const ids = effectiveSelectedIdSet.has(row.dataset.fileEntryId) ? effectiveSelectedIds : [row.dataset.fileEntryId];
    const entries = knownFiles.filter((entry) => ids.includes(entry.id));
    if (entries.length !== ids.length || entries.some((entry) => !entryCanWrite(entry, { canEditLocalFiles }))) { event.preventDefault(); return; }
    event.dataTransfer.setData("application/x-vcontrolhub-files", JSON.stringify({ ids, nodeIds: [...new Set(entries.map((entry) => entry.storageNodeId))] }));
    event.dataTransfer.effectAllowed = "move";
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (event.dataTransfer.types.includes("application/x-vcontrolhub-files") && (event.target as HTMLElement).closest("[data-file-drop-path]")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes("application/x-vcontrolhub-files")) return;
    event.preventDefault();
    event.stopPropagation();
    const folder = (event.target as HTMLElement).closest<HTMLElement>("[data-file-drop-path]");
    if (!folder || isPending) return;
    try {
      const payload = JSON.parse(event.dataTransfer.getData("application/x-vcontrolhub-files")) as { ids: string[]; nodeIds: string[] };
      if (!Array.isArray(payload.ids) || !payload.ids.length || payload.ids.length > MAX_OPERATION_ENTRIES || payload.ids.some((id) => typeof id !== "string") || payload.nodeIds.length !== 1 || payload.nodeIds[0] !== folder.dataset.fileNodeId) throw new Error(t("fileOperations.sameNode"));
      if (payload.ids.includes(folder.dataset.fileEntryId ?? "")) return;
      setDropMove({ ids: payload.ids, path: folder.dataset.fileDropPath!, requestId: randomId() });
    } catch (error) {
      showToast("error", getErrorMessage(error, t("common.requestFailed")));
    }
  }

  function confirmMove() {
    if (!dropMove) return;
    const target = dropMove;
    startTransition(async () => {
      try {
        await submitFileOperation({ action: "move", fileEntryIds: target.ids, targetDir: target.path, policy: "skip" }, target.requestId);
        setDropMove(null);
        clearSelection();
        showToast("info", t("fileOperations.queued"));
      } catch (error) {
        showToast("error", getErrorMessage(error, t("common.requestFailed")));
      }
    });
  }

  return {
    isPending, onDragStartCapture, onDragOver, onDrop,
    move: { dropMove, setDropMove, confirmMove, isPending },
    archive: { archiveName, setArchiveName, handleBatchCompress, selectedCount },
  };
}

type Operations = ReturnType<typeof useFileListOperations>;

export function DropMoveDialog({ dropMove, setDropMove, confirmMove, isPending }: Operations["move"]) {
  const { t } = useI18n();
  return (
    <Dialog
      size="sm"
      open={dropMove !== null}
      busy={isPending}
      onClose={() => setDropMove(null)}
      title={t("fileOperations.move")}
      footer={<>
        <ActionButton variant="secondary" disabled={isPending} onClick={() => setDropMove(null)}>{t("common.cancel")}</ActionButton>
        <ActionButton loading={isPending} onClick={confirmMove}>{t("filesPage.drive.moveHere")}</ActionButton>
      </>}
    >
      <p className="break-all text-sm text-[var(--text-secondary)]">{t("fileOperations.confirmDrop", { count: dropMove?.ids.length ?? 0, path: dropMove?.path ?? "" })}</p>
    </Dialog>
  );
}

export function ArchiveDialog({ archiveName, setArchiveName, handleBatchCompress, selectedCount }: Operations["archive"]) {
  const { t } = useI18n();
  return (
    <Dialog
      size="sm"
      open={archiveName !== null}
      onClose={() => setArchiveName(null)}
      title={t("filesPage.compressDialog.title")}
      description={t("filesPage.compressDialog.description", { count: selectedCount })}
      footer={<>
        <ActionButton variant="secondary" onClick={() => setArchiveName(null)}>{t("common.cancel")}</ActionButton>
        <ActionButton
          type="submit"
          form="files-archive-form"
          icon={<IconArchive size={16} aria-hidden />}
          disabled={!isValidArchiveName(archiveName ?? "")}
        >
          {t("filesPage.compressDialog.submit")}
        </ActionButton>
      </>}
    >
      <form
        id="files-archive-form"
        onSubmit={(event) => {
          event.preventDefault();
          const name = archiveName?.trim() ?? "";
          if (!isValidArchiveName(name)) return;
          setArchiveName(null);
          handleBatchCompress(name);
        }}
      >
        <FormField
          label={t("filesPage.compressDialog.nameLabel")}
          htmlFor="files-archive-name"
          hint={archiveName !== null && archiveName.trim() && !isValidArchiveName(archiveName) ? undefined : t("filesPage.compressDialog.nameHint")}
          error={archiveName !== null && archiveName.trim() && !isValidArchiveName(archiveName) ? t("filesPage.compressDialog.nameInvalid", { max: ARCHIVE_NAME_MAX_LENGTH }) : undefined}
        >
          <input
            id="files-archive-name"
            value={archiveName ?? ""}
            onChange={(event) => setArchiveName(event.currentTarget.value)}
            maxLength={ARCHIVE_NAME_MAX_LENGTH + 20}
            autoComplete="off"
            spellCheck={false}
            className={UI_INPUT}
          />
        </FormField>
      </form>
    </Dialog>
  );
}
