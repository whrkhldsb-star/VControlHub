"use client";

import { useCallback, useEffect, useState } from "react";

import { getInitialExpandedTreePaths, type FilesApiResponse } from "./files-browser-helpers";

/** The folders open in the drive tree: those leading to the folder on screen are opened as it changes. */
export function useDriveTreeExpansion(initialData: FilesApiResponse, data: FilesApiResponse) {
  const treeLocation = `${data.nodeIdFilter}:${data.currentPath}`;
  const [treeExpansion, setTreeExpansion] = useState(() => ({
    location: treeLocation,
    paths: getInitialExpandedTreePaths(initialData.tree, initialData.currentPath),
  }));
  // Derived state sync: fold newly-ancestral tree paths in when the location
  // changes. Runs in an effect (not during render) so navigation renders once.
  /* eslint-disable react-hooks/set-state-in-effect -- one-shot derived-state sync, same intentional pattern as install-dialog.tsx */
  useEffect(() => {
    setTreeExpansion((current) => {
      if (current.location === treeLocation) return current;
      return {
        location: treeLocation,
        paths: new Set([...current.paths, ...getInitialExpandedTreePaths(data.tree, data.currentPath)]),
      };
    });
    // Re-derive only on location change, mirroring the previous render-time check.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeLocation]);
  /* eslint-enable react-hooks/set-state-in-effect */
  const toggleTreePath = useCallback((path: string) => {
    setTreeExpansion((current) => {
      const next = new Set(current.paths);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { ...current, paths: next };
    });
  }, []);

  return { treeExpansion, toggleTreePath };
}
