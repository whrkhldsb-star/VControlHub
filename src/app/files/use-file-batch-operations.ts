"use client";

/**
 * Batch operation hooks for file list — delete / move / compress.
 *
 * Extracted from file-list-client.tsx (super-large client component
 * decomposition). Centralizes the three batch action callbacks that share
 * the same selection/progress/router state, so the main component is no
 * longer responsible for orchestrating cross-cutting batch state machines.
 *
 * Each hook returns a single `useCallback`-wrapped handler with all the
 * progress / toast / refresh side-effects encapsulated inside. The
 * caller owns a single `useTransition()` and passes its `startTransition`
 * down, so `isPending` remains consistent across all three actions (the
 * file-batch-toolbar reads one pending flag).
 */
import { useCallback, useEffect, useRef, type TransitionStartFunction } from "react";
import type { useRouter } from "next/navigation";

import { api } from "@/lib/http/api-client";
import { MAX_ARCHIVE_ENTRIES } from "@/lib/files/operation-limits";
import { isAbortError } from "@/lib/errors/adapters";
import { supportsLocalArchives, type FileProp } from "./file-entry-utils";
import { defaultArchiveName } from "./file-list-model";
import { getErrorMessage } from "@/lib/http/error-message";
import type { ToastFn } from "@/components/toast-provider";

type Setter<T> = (value: T) => void;

type CommonInput = {
  /** Read-only list of currently-effective selected file ids (string[] from getSelectionSummary). */
  effectiveSelectedIds: readonly string[];
  files: FileProp[];
  router: ReturnType<typeof useRouter>;
  clearSelection: () => void;
  onRefresh?: () => void;
  currentSelectionScopeKey: string;
  showToast: ToastFn;
  t: (key: string, vars?: Record<string, string | number>) => string;
  setCompressing: Setter<boolean>;
  setSelectedIds: Setter<Set<string>>;
  setSelectedScopeKey: Setter<string>;
  startTransition: TransitionStartFunction;
};

export type UseBatchCompressInput = CommonInput & {
  /**
   * The folder on the node to write the archive to, or undefined for the
   * selected files' own folder. In the all-locations view the browsing path
   * is virtual ("Node__id/dir"): sent as the target, the server created that
   * path as a real folder on the node and put the archive in it.
   */
  currentPath: string | undefined;
};

/**
 * Hook factory returning a single batch-compress callback. Posts to
 * `/api/files/compress` with the relative paths of the current
 * selection. Refuses cross-storage-node selections (the API can only
 * write into a single mount).
 */
export function useBatchCompress(input: UseBatchCompressInput) {
  const {
    effectiveSelectedIds,
    files,
    router,
    clearSelection,
    onRefresh,
    currentPath,
    currentSelectionScopeKey,
    showToast,
    t,
    setCompressing,
    setSelectedIds,
    setSelectedScopeKey,
    startTransition,
  } = input;

  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  return useCallback((outputName?: string) => {
    if (effectiveSelectedIds.length > MAX_ARCHIVE_ENTRIES) {
      showToast("error", t("filesPage.batch.compressLimit", { max: MAX_ARCHIVE_ENTRIES }));
      return;
    }
    const ids = [...effectiveSelectedIds];
    const filesById = new Map(files.map((file) => [file.id, file]));
    const selectedFiles = ids
      .map((id) => filesById.get(id))
      .filter((file): file is FileProp => Boolean(file));
    if (selectedFiles.length === 0) return;
    // The name chosen in the archive dialog; the dialog's own proposal when none was given.
    const archiveName = outputName?.trim() || defaultArchiveName(selectedFiles.map((file) => file.name));

    const storageNodeId = selectedFiles[0]!.storageNodeId;
    if (selectedFiles.some((file) => file.storageNodeId !== storageNodeId)) {
      showToast("error", t("filesPage.batch.compressCrossStorageUnsupported"));
      return;
    }
    // Server compress is LOCAL-only (`tar` on node.basePath). Guard here
    // as well as in the toolbar so keyboard/programmatic callers cannot
    // hit a guaranteed 400 for SFTP selections.
    if (selectedFiles.some((file) => !supportsLocalArchives(file.storageNodeDriver))) {
      showToast("error", t("filesPage.batch.compressLocalOnly"));
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setCompressing(true);
    startTransition(async () => {
      try {
        const data = await api.post<{ message?: string }>("/api/files/compress", {
          storageNodeId,
          relativePaths: selectedFiles.map((file) => file.relativePath),
          targetDir: currentPath,
          outputName: archiveName,
        }, { signal: controller.signal });
        showToast(
          "success",
          data.message ?? t("filesPage.batch.compressSuccess", { count: selectedFiles.length }),
        );
        if (onRefresh) {
          onRefresh();
        } else {
          router.refresh();
        }
        clearSelection();
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          // Only when this one was the latest: a newer one is on its way.
          if (abortRef.current === controller) setCompressing(false);
          return;
        }
        showToast("error", getErrorMessage(error, t("filesPage.batch.compressFailed")));
        setCompressing(false);
        setSelectedScopeKey(currentSelectionScopeKey);
        setSelectedIds(new Set(ids));
      }
    });
  }, [
    effectiveSelectedIds,
    files,
    showToast,
    t,
    setCompressing,
    currentPath,
    onRefresh,
    router,
    clearSelection,
    currentSelectionScopeKey,
    setSelectedIds,
    setSelectedScopeKey,
    startTransition,
  ]);
}
