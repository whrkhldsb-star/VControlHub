"use client";

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { formatBytes } from "@/lib/format/bytes";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { withFileLineEndings } from "./text-preview-helpers";
import { isEditConflict, type DraftVersion } from "./use-edit-conflict";
import type { PreviewMetaState, PreviewState, SaveResponse } from "./text-preview-types";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/**
 * Saving the edited text, against the version it was read at, and on a server-bound node reloading the service
 * that reads it (a systemd unit or a compose project).
 */
export function useTextPreviewSave({
  fileEntryId, sshBound, nodeId, relativePath, serverId, reloadUnit, reloadKind, editMode,
  draft, originalContent, draftVersion, setDraftVersion, setState, loadVersionRef, draftRevision,
  setEditMode, setShowDiffReview, setSaveStatus, setSaveMessage, setReloadMessage, onConflict, t,
}: {
  fileEntryId?: string;
  sshBound: boolean;
  nodeId?: string;
  relativePath?: string;
  serverId?: string;
  reloadUnit?: string;
  reloadKind?: "systemd" | "compose";
  editMode: boolean;
  draft: string;
  originalContent: string;
  draftVersion: DraftVersion;
  setDraftVersion: Dispatch<SetStateAction<DraftVersion>>;
  setState: Dispatch<SetStateAction<PreviewState>>;
  /** Bumped by every new read: a save that finishes after one does not touch the file now shown. */
  loadVersionRef: MutableRefObject<number>;
  /** Bumped by every draft change: a save of an older draft does not end the editing. */
  draftRevision: MutableRefObject<number>;
  setEditMode: (next: boolean) => void;
  setShowDiffReview: (next: boolean) => void;
  setSaveStatus: (next: PreviewMetaState["saveStatus"]) => void;
  setSaveMessage: (next: string) => void;
  setReloadMessage: (next: string) => void;
  /** The file changed since it was read: the draft stays, and the editor asks what to do with it. */
  onConflict: () => void;
  t: TFn;
}) {
  const performSave = useCallback(async (against: DraftVersion = draftVersion): Promise<number | null> => {
    if (!fileEntryId) return null;
    const versionAtSave = loadVersionRef.current;
    const revision = draftRevision.current;
    const content = withFileLineEndings(draft, originalContent);
    function finishSave(bytes: number) {
      setState({ loading: false, content, error: null });
      setShowDiffReview(false);
      if (revision !== draftRevision.current) {
        setSaveStatus("idle");
        setSaveMessage(t("textPreview.saved.newerDraft", { bytes: formatBytes(bytes) }));
        return null;
      }
      setEditMode(false);
      setSaveStatus("saved");
      setSaveMessage(t("textPreview.saved.success", { bytes: formatBytes(bytes) }));
      return bytes;
    }
    setSaveStatus("saving");
    setSaveMessage("");
    setReloadMessage("");
    try {
      if (sshBound && nodeId && relativePath) {
        const response = await api.post<{
          success: boolean;
          byteSize: number;
          contentVersion?: string; lastModifiedMs?: number | null;
        }>(`/api/storage/sftp-ops`, {
          action: "write",
          nodeId,
          path: relativePath,
          content,
          // Refused with 409 when the remote file changed since load.
          ...(against.contentVersion ? { expectedContentVersion: against.contentVersion } : {}),
          ...(typeof against.lastModifiedMs === "number"
            ? { expectedLastModifiedMs: against.lastModifiedMs }
            : {}),
        });
        if (versionAtSave !== loadVersionRef.current) return null;
        setDraftVersion({
          updatedAt: new Date().toISOString(),
          // Prefer the mtime the server observed after writing; falling back to
          // the local clock would make the *next* save's token disagree with the
          // remote file and 409 against the user's own write.
          contentVersion: response.contentVersion,
          lastModifiedMs: response.lastModifiedMs ?? null,
        });
        return finishSave(response.byteSize);
      }
      const response = await api.put<SaveResponse>(`/api/files/editable/${fileEntryId}`, {
        content,
        expectedUpdatedAt: against.updatedAt,
        expectedLastModifiedMs: against.lastModifiedMs,
      });
      if (versionAtSave !== loadVersionRef.current) return null;
      setDraftVersion({
        updatedAt: response.file.updatedAt,
        lastModifiedMs: response.file.lastModifiedMs,
      });
      return finishSave(response.file.byteSize);
    } catch (err) {
      if (versionAtSave !== loadVersionRef.current) return null;
      setSaveStatus("error");
      if (isEditConflict(err)) {
        setSaveMessage(t("textPreview.conflict.notSaved"));
        setShowDiffReview(false);
        onConflict();
        return null;
      }
      setSaveMessage(getErrorMessage(err, t("textPreview.error.saveFailed")));
      return null;
    }
  }, [
    draftRevision,
    loadVersionRef,
    setDraftVersion,
    setState,
    sshBound,
    nodeId,
    relativePath,
    draft,
    originalContent,
    draftVersion,
    fileEntryId,
    onConflict,
    setEditMode,
    setReloadMessage,
    setSaveMessage,
    setSaveStatus,
    setShowDiffReview,
    t,
  ]);

  const handleSave = useCallback(async () => {
    await performSave();
  }, [performSave]);

  // Only systemd needs a unit. Compose can update the entire project.
  const reloadReady = (reloadKind === "compose" && Boolean(nodeId && relativePath)) || (reloadKind === "systemd" && Boolean(reloadUnit && nodeId));
  const canReloadAfterSave = Boolean(sshBound && serverId && reloadReady && editMode);

  const handleSaveAndReload = useCallback(async () => {
    const versionAtSave = loadVersionRef.current;
    const bytes = await performSave();
    if (bytes === null) return;
    if (!serverId || !reloadReady) return;
    setSaveStatus("reloading");
    setReloadMessage("");
    try {
      const body =
        reloadKind === "compose"
          ? {
              kind: "compose" as const,
              // The server resolves the file against the node's root (see the reload route).
              composeFile: { storageNodeId: nodeId, relativePath },
              ...(reloadUnit ? { service: reloadUnit } : {}),
            }
          : { kind: "systemd" as const, unit: reloadUnit, storageNodeId: nodeId };
      const response = await api.post<{
        success: boolean;
        exitCode: number | null;
        stdout?: string;
        stderr?: string;
      }>(`/api/servers/${serverId}/reload`, body);
      if (versionAtSave !== loadVersionRef.current) return;
      if (response.success) {
        setSaveStatus("reloaded");
        setSaveMessage(t("textPreview.saved.reloaded", { bytes: formatBytes(bytes) }));
        setReloadMessage(t("textPreview.reloaded.message"));
      } else {
        setSaveStatus("error");
        setSaveMessage(t("textPreview.saved.reloadedFailed", { bytes: formatBytes(bytes) }));
        setReloadMessage(
          `exit=${response.exitCode ?? "?"}${response.stderr ? ` · ${response.stderr.split("\n")[0]?.slice(0, 200) ?? ""}` : ""}`,
        );
      }
    } catch (err) {
      if (versionAtSave !== loadVersionRef.current) return;
      setSaveStatus("error");
      setSaveMessage(t("textPreview.saved.reloadFailed", { bytes: formatBytes(bytes) }));
      setReloadMessage(getErrorMessage(err, t("textPreview.error.reloadFailed")));
    }
  }, [
    loadVersionRef,
    performSave,
    serverId,
    nodeId,
    reloadReady,
    reloadUnit,
    reloadKind,
    relativePath,
    setSaveMessage,
    setSaveStatus,
    setReloadMessage,
    t,
  ]);

  return { handleSave, handleSaveAndReload, canReloadAfterSave, saveAgainst: performSave };
}
