"use client";

import { useCallback, useState } from "react";
import { MAX_OPERATION_ENTRIES } from "@/lib/files/operation-limits";

export type UseFileSelectionInput = {
  currentSelectionScopeKey: string;
};

export type UseFileSelectionResult = {
  selectedIds: Set<string>;
  setSelectedIds: (ids: Set<string>) => void;
  selectedScopeKey: string;
  setSelectedScopeKey: (key: string) => void;
  /** An archive of the selection is being made. */
  compressing: boolean;
  setCompressing: (compressing: boolean) => void;
  selectedScopeMatches: boolean;
  toggleAll: (allFileIds: string[], allSelected: boolean) => void;
  toggleOne: (id: string) => void;
  clearSelection: () => void;
};

/**
 * Bulk-selection state for file lists.
 *
 * Tracks:
 *   - selectedIds (Set<string>) — ids of files the user has selected
 *   - selectedScopeKey — guards against stale selections when the
 *     visible file set changes (different folder / search query). When
 *     the key changes, the helper that derives "effectiveSelectedIds"
 *     treats the previous selection as if it were empty.
 *
 * `toggleAll` / `toggleOne` / `clearSelection` keep the scope key
 * current and end what was shown of an archive being made.
 */
export function useFileSelection({
  currentSelectionScopeKey,
}: UseFileSelectionInput): UseFileSelectionResult {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectedScopeKey, setSelectedScopeKey] = useState(
    () => currentSelectionScopeKey,
  );
  const [compressing, setCompressing] = useState(false);

  const selectedScopeMatches = selectedScopeKey === currentSelectionScopeKey;

  const toggleAll = useCallback(
    (allFileIds: string[], allSelected: boolean) => {
      setSelectedScopeKey(currentSelectionScopeKey);
      setCompressing(false);
      setSelectedIds((prev) => {
        const next = selectedScopeMatches ? new Set(prev) : new Set<string>();
        for (const id of allFileIds) { if (allSelected) next.delete(id); else if (next.size < MAX_OPERATION_ENTRIES) next.add(id); }
        return next;
      });
    },
    [currentSelectionScopeKey, selectedScopeMatches],
  );

  const toggleOne = useCallback(
    (id: string) => {
      setSelectedScopeKey(currentSelectionScopeKey);
      setCompressing(false);
      setSelectedIds((prev) => {
        const base = selectedScopeMatches ? prev : new Set<string>();
        const next = new Set(base);
        if (next.has(id)) {
          next.delete(id);
        } else {
          if (next.size < MAX_OPERATION_ENTRIES) next.add(id);
        }
        return next;
      });
    },
    [currentSelectionScopeKey, selectedScopeMatches],
  );

  const clearSelection = useCallback(() => {
    setSelectedScopeKey(currentSelectionScopeKey);
    setSelectedIds(new Set());
    setCompressing(false);
  }, [currentSelectionScopeKey]);

  return {
    selectedIds,
    setSelectedIds,
    selectedScopeKey,
    setSelectedScopeKey,
    compressing,
    setCompressing,
    selectedScopeMatches,
    toggleAll,
    toggleOne,
    clearSelection,
  };
}
