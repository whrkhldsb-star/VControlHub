"use client";

import { useRouter } from "next/navigation";
import { redirectForSession } from "@/lib/http/redirect-for-session";

/**
 * File actions for the drive: one provider owns every dialog (rename, move,
 * copy, delete, share, tags) so a row's menu, its context menu, the details
 * drawer and the selection bar all open the same dialog through
 * `useFileActions().run(...)`. A dialog outlives the menu that opened it.
 *
 * Single entries rename, move and delete through the API and
 * report back at once; several entries (and every copy) go to the background
 * file-operation queue, whose progress the operations panel shows.
 */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useToast } from "@/components/toast-provider";
import { Dialog } from "@/components/ui/dialog";
import { FormField, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { getErrorMessage, thrownActionMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { useSessionGate } from "@/lib/auth/session-context";
import { ApiError } from "@/lib/http/api-client-error";
import { ShareDialog } from "@/components/storage/file-sharing-dialogs";
import { FilePreferencesDialog } from "./file-preferences-dialog";
import { containingFolderPath } from "@/lib/files/file-links";
import { FolderBrowser } from "./folder-destination-picker";
import { DestinationNodeList, type DestinationNode } from "./destination-nodes";
import { openFileOperations, submitFileOperation } from "./file-operation-controls";
import { randomId } from "@/lib/ui/random-id";

/** An indexed entry an action can work on. */
export type FileActionTarget = {
  id: string;
  name: string;
  entryType: "FILE" | "DIRECTORY";
  /** Path inside its storage node. */
  relativePath: string;
  storageNodeId: string;
  storageNodeName?: string;
  favorite?: boolean;
};

type PendingAction =
  | { kind: "rename"; target: FileActionTarget }
  | { kind: "move" | "copy" | "delete"; targets: FileActionTarget[] }
  | { kind: "share"; targets: FileActionTarget[] }
  | { kind: "tags"; target: FileActionTarget };

type FileActionsApi = {
  rename: (target: FileActionTarget) => void;
  move: (targets: FileActionTarget[]) => void;
  copy: (targets: FileActionTarget[]) => void;
  remove: (targets: FileActionTarget[]) => void;
  /** A temporary public link for a file, or one each for several files. */
  share: (targets: FileActionTarget[]) => void;
  editTags: (target: FileActionTarget) => void;
  toggleFavorite: (target: FileActionTarget) => Promise<void>;
  /** Unpack a ZIP/tar archive on a LOCAL node into a new folder beside it. */
  extract: (target: FileActionTarget) => Promise<void>;
};

const FileActionsContext = createContext<FileActionsApi | null>(null);

export function useFileActions(): FileActionsApi {
  const actions = useContext(FileActionsContext);
  if (!actions) throw new Error("useFileActions must be used inside FileActionsProvider");
  return actions;
}

/**
 * Names the server accepts (path-utils `normalizeStorageEntryName`): spaces
 * and : * ? " < > | are fine. A node on Windows refuses those six itself, with
 * its own message.
 */
const INVALID_NAME_CHARS = /[\u0000-\u001f\u007f\\/]/;
const MAX_NAME_BYTES = 255;

export function validateEntryName(name: string): "required" | "invalidChars" | "dots" | "tooLong" | null {
  const value = name.trim();
  if (!value) return "required";
  if (value === "." || value === "..") return "dots";
  if (INVALID_NAME_CHARS.test(value)) return "invalidChars";
  // In bytes, as the server and the filesystem measure a name: 86 Chinese characters are 258 of them.
  if (value.length > MAX_NAME_BYTES || new TextEncoder().encode(value).length > MAX_NAME_BYTES) return "tooLong";
  return null;
}

export function FileActionsProvider({ children, onChanged, onCleared, nodes }: {
  children: ReactNode;
  /** The storage nodes of the page, for "copy to" and "move to" another node. */
  nodes?: DestinationNode[];
  /** Refresh the listing after a change finished. */
  onChanged?: () => void;
  /** Clear the selection after a batch action was accepted. */
  onCleared?: () => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [pending, setPending] = useState<PendingAction | null>(null);
  const latest = useRef({ onChanged, onCleared });
  useEffect(() => {
    latest.current = { onChanged, onCleared };
  }, [onChanged, onCleared]);
  const close = useCallback(() => setPending(null), []);
  const changed = useCallback(() => latest.current.onChanged?.(), []);
  const cleared = useCallback(() => latest.current.onCleared?.(), []);

  const toggleFavorite = useCallback(async (target: FileActionTarget) => {
    try {
      await api.patch("/api/files/preferences", { fileEntryId: target.id, favorite: !target.favorite });
      addToast("success", t(target.favorite ? "filesPage.drive.unfavorited" : "filesPage.drive.favorited", { name: target.name }));
      window.dispatchEvent(new Event("file-preferences-changed"));
      changed();
    } catch (error) {
      addToast("error", getErrorMessage(error, t("filePreferences.failed")));
    }
  }, [addToast, changed, t]);

  const extract = useCallback(async (target: FileActionTarget) => {
    addToast("info", t("filesPage.drive.extracting", { name: target.name }));
    try {
      const data = await api.post<{ message?: string }>("/api/files/extract", {
        nodeId: target.storageNodeId,
        relativePath: target.relativePath,
        driver: "LOCAL",
        name: target.name,
      });
      addToast("success", data.message || t("archivePreview.extractDone"));
      changed();
    } catch (error) {
      addToast("error", getErrorMessage(error, t("archivePreview.extractFailed")));
    }
  }, [addToast, changed, t]);

  const actions = useMemo<FileActionsApi>(() => ({
    rename: (target) => setPending({ kind: "rename", target }),
    move: (targets) => setPending({ kind: "move", targets }),
    copy: (targets) => setPending({ kind: "copy", targets }),
    remove: (targets) => setPending({ kind: "delete", targets }),
    share: (targets) => setPending({ kind: "share", targets }),
    editTags: (target) => setPending({ kind: "tags", target }),
    toggleFavorite,
    extract,
  }), [extract, toggleFavorite]);

  return (
    <FileActionsContext.Provider value={actions}>
      {children}
      {pending?.kind === "rename" ? <RenameDialog key={pending.target.id} target={pending.target} onClose={close} onDone={changed} /> : null}
      {pending?.kind === "move" || pending?.kind === "copy" ? (
        <TransferDialog key={pending.kind} mode={pending.kind} targets={pending.targets} nodes={nodes} onClose={close} onDone={changed} onQueued={cleared} />
      ) : null}
      {pending?.kind === "delete" ? <DeleteDialog targets={pending.targets} onClose={close} onDone={changed} onQueued={cleared} /> : null}
      {pending?.kind === "share" ? <ShareDialog targets={pending.targets} onClose={close} /> : null}
      {pending?.kind === "tags" ? (
        <FilePreferencesDialog fileEntryId={pending.target.id} name={pending.target.name} favorite={Boolean(pending.target.favorite)} onClose={close} onSaved={changed} />
      ) : null}
    </FileActionsContext.Provider>
  );
}

function nameErrorText(t: (key: string, vars?: Record<string, string | number>) => string, reason: ReturnType<typeof validateEntryName>) {
  return reason ? t(`filesPage.drive.nameError.${reason}`) : "";
}

function RenameDialog({ target, onClose, onDone }: { target: FileActionTarget; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const { currentTeamId } = useSessionGate();
  const router = useRouter();
  const { addToast } = useToast();
  const formId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(target.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reason = validateEntryName(name);
  const unchanged = name.trim() === target.name;

  // Select the base name, as desktop file managers do, so typing keeps the extension.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const dot = target.entryType === "FILE" ? target.name.lastIndexOf(".") : -1;
    input.focus();
    input.setSelectionRange(0, dot > 0 ? dot : target.name.length);
  }, [target]);

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={t("renameInlineForm.rename")}
      description={<span className="break-all">{target.name}</span>}
      initialFocusRef={inputRef}
      footer={<>
        <ActionButton variant="secondary" disabled={busy} onClick={onClose}>{t("common.cancel")}</ActionButton>
        <ActionButton type="submit" form={formId} loading={busy} disabled={Boolean(reason) || unchanged}>{t("renameInlineForm.confirm")}</ActionButton>
      </>}
    >
      <form
        id={formId}
        noValidate
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || reason || unchanged) return;
          setBusy(true);
          setError("");
          try {
            const result = await api.patch<{ success?: string }>(`/api/files/${encodeURIComponent(target.id)}`, {
              operation: "rename", newName: name.trim(),
            }, { expectedTeamId: currentTeamId });
            addToast("success", result?.success ?? t("filesPage.drive.renamed"));
            onClose();
            onDone();
          } catch (cause) {
            if (redirectForSession(cause, router)) return;
            setError(thrownActionMessage(cause, t, t("storagePage.action.fileRenameFailed")));
          } finally {
            setBusy(false);
          }
        }}
      >
        <FormField label={t("renameInlineForm.newName")} htmlFor={`${formId}-name`} error={error || (name ? nameErrorText(t, reason) : "")}>
          <input
            ref={inputRef}
            id={`${formId}-name`}
            className={UI_INPUT}
            value={name}
            maxLength={255}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </FormField>
      </form>
    </Dialog>
  );
}

function TransferDialog({ mode, targets, nodes, onClose, onDone, onQueued }: {
  mode: "move" | "copy";
  targets: FileActionTarget[];
  nodes?: DestinationNode[];
  onClose: () => void;
  onDone: () => void;
  onQueued: () => void;
}) {
  const { t } = useI18n();
  const { currentTeamId } = useSessionGate();
  const router = useRouter();
  const { addToast } = useToast();
  const first = targets[0]!;
  const sourceFolders = useMemo(() => new Set(targets.map((target) => containingFolderPath(target.relativePath))), [targets]);
  const startPath = sourceFolders.size === 1 ? [...sourceFolders][0]! : "";
  const [path, setPath] = useState(startPath);
  // The node the items go to: the one they are on until another is opened from "Locations".
  const [nodeId, setNodeId] = useState(first.storageNodeId);
  const canChoose = Boolean(nodes?.some(node => node.id !== first.storageNodeId && node.canWrite !== false));
  const [choosing, setChoosing] = useState(() => mode === "copy" && canChoose
    && nodes?.find(node => node.id === first.storageNodeId)?.canWrite === false);
  const across = nodeId !== first.storageNodeId;
  const destination = nodes?.find((node) => node.id === nodeId);
  const [ready, setReady] = useState(false);
  const [policy, setPolicy] = useState<"rename" | "skip" | "overwrite">("rename");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const policyId = useId();
  const movedFolders = useMemo(() => new Set(targets.filter((target) => target.entryType === "DIRECTORY").map((target) => target.relativePath)), [targets]);
  // Moving into the folder the items already sit in, or into a moved folder, is a no-op or a loop.
  const sameFolder = !across && mode === "move" && sourceFolders.size === 1 && sourceFolders.has(path);
  const insideMoved = !across && [...movedFolders].some((folder) => path === folder || path.startsWith(`${folder}/`));
  const blocked = choosing || !ready || sameFolder || insideMoved;
  const label = targets.length === 1 ? first.name : t("filesPage.drive.itemCount", { count: targets.length });

  async function submit() {
    if (busy || blocked) return;
    setBusy(true);
    setError("");
    const targetDir = path || ".";
    try {
      if (mode === "move" && targets.length === 1 && !across) {
        const result = await api.patch<{ success?: string }>(`/api/files/${encodeURIComponent(first.id)}`, {
          operation: "move", targetDir, conflictPolicy: policy,
        }, { expectedTeamId: currentTeamId });
        addToast("success", result?.success ?? t("filesPage.drive.moved", { name: first.name }));
        onClose();
        onDone();
        return;
      }
      const ids = targets.map((target) => target.id);
      const key = JSON.stringify([mode, ids, targetDir, policy, nodeId]);
      if (attempt.current?.key !== key) attempt.current = { key, id: randomId() };
      await submitFileOperation({ action: mode, fileEntryIds: ids, targetDir, policy, ...(across && { targetNodeId: nodeId }) }, attempt.current.id);
      attempt.current = null;
      addToast("info", t("fileOperations.queued"), { action: { label: t("fileOperations.view"), onSelect: openFileOperations } });
      onClose();
      onQueued();
    } catch (cause) {
      if (redirectForSession(cause, router)) return;
      const details = cause instanceof ApiError ? cause.body.details : undefined;
      if (details && typeof details === "object" && "needsReconcile" in details && details.needsReconcile) onDone();
      setError(thrownActionMessage(cause, t, t(mode === "move" ? "filesPage.move.errorMoveFailed" : "common.requestFailed")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      busy={busy}
      title={t(mode === "move" ? "filesPage.drive.moveTo" : "filesPage.drive.copyTo")}
      description={<span className="break-all">{label}</span>}
      footer={<>
        <ActionButton variant="secondary" disabled={busy} onClick={onClose}>{t("common.cancel")}</ActionButton>
        <ActionButton loading={busy} disabled={blocked} onClick={() => void submit()}>
          {t(mode === "move" ? "filesPage.drive.moveHere" : "filesPage.drive.copyHere")}
        </ActionButton>
      </>}
    >
      <div className="flex flex-col gap-4">
        {choosing && nodes ? (
          <DestinationNodeList nodes={nodes} currentNodeId={first.storageNodeId} onOpen={(next) => {
            setReady(false);
            setNodeId(next);
            setPath(next === first.storageNodeId ? startPath : "");
            setChoosing(false);
          }} />
        ) : (
          <FolderBrowser
            key={nodeId}
            nodeId={nodeId}
            nodeName={destination?.name ?? first.storageNodeName}
            path={path}
            onPathChange={setPath}
            disabledPaths={mode === "move" && !across ? movedFolders : undefined}
            onReadyChange={setReady}
            allowCreate
            onLocations={canChoose ? () => setChoosing(true) : undefined}
          />
        )}
        {across && !choosing ? (
          <Notice tone="info">{t(mode === "move" ? "filesPage.transfer.moveAcross" : "filesPage.transfer.copyAcross", { node: destination?.name ?? "" })}</Notice>
        ) : null}
        {sameFolder ? <p className="text-xs text-[var(--text-muted)]">{t("filesPage.drive.sameFolderHint")}</p> : null}
        {insideMoved ? <p className="text-xs text-[var(--warning)]">{t("filesPage.drive.insideMovedHint")}</p> : null}
        <FormField label={t("fileOperations.conflict")} htmlFor={policyId}>
          <select id={policyId} className={UI_INPUT} value={policy} disabled={busy}
            onChange={(event) => setPolicy(event.currentTarget.value as typeof policy)}>
            {(["rename", "skip", "overwrite"] as const).map((value) => (
              <option key={value} value={value}>{t(`fileOperations.${value}`)}</option>
            ))}
          </select>
        </FormField>
        {policy === "overwrite" ? (
          <Notice tone="warning">{t(mode === "move" ? "fileOperations.moveOverwriteNotice" : "fileOperations.overwriteNotice")}</Notice>
        ) : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
      </div>
    </Dialog>
  );
}

function DeleteDialog({ targets, onClose, onDone, onQueued }: {
  targets: FileActionTarget[];
  onClose: () => void;
  onDone: () => void;
  onQueued: () => void;
}) {
  const { t } = useI18n();
  const { currentTeamId } = useSessionGate();
  const router = useRouter();
  const { addToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<string | null>(null);
  const first = targets[0]!;
  const description = targets.length === 1
    ? t(first.entryType === "DIRECTORY" ? "filesPage.actions.confirmDeleteFolder" : "filesPage.actions.confirmDelete", { name: first.name })
    : t("filesPage.drive.confirmDeleteMany", { count: targets.length });

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (targets.length === 1) {
        const result = await api.delete<{ success?: string }>(`/api/files/${encodeURIComponent(first.id)}`, { expectedTeamId: currentTeamId });
        addToast("success", result?.success ?? t("filesPage.drive.deleted", { name: first.name }));
        onClose();
        onDone();
        return;
      }
      attempt.current ??= randomId();
      await submitFileOperation({ action: "delete", fileEntryIds: targets.map((target) => target.id), targetDir: ".", policy: "skip" }, attempt.current);
      addToast("info", t("fileOperations.queued"), { action: { label: t("fileOperations.view"), onSelect: openFileOperations } });
      onClose();
      onQueued();
    } catch (cause) {
      if (redirectForSession(cause, router)) return;
      setError(thrownActionMessage(cause, t, t("storagePage.action.fileDeleteFailed")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConfirmDialog
      open
      title={t("common.delete")}
      description={description}
      cancelLabel={t("common.cancel")}
      confirmLabel={t("common.confirmDelete")}
      onCancel={onClose}
      onConfirm={() => void confirm()}
      busy={busy}
      error={error || undefined}
    />
  );
}
