"use client";

import { useEffect, type RefObject } from "react";

/** Desktop-drive keys: `/` focuses the search, Escape closes the phone's sidebar. */
export function useDriveShortcuts({ searchInputRef, mobileSidebarOpen, setMobileSidebarOpen }: {
  searchInputRef: RefObject<HTMLInputElement | null>;
  mobileSidebarOpen: boolean;
  setMobileSidebarOpen: (open: boolean) => void;
}) {
  // Keep the browser feeling like a desktop drive: `/` focuses search and
  // Escape closes transient UI. Ignore shortcuts while typing in another
  // control so normal file-name entry is never interrupted.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const editing = target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]');
      if (event.defaultPrevented || event.isComposing || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (event.key === "/" && !editing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === "Escape" && mobileSidebarOpen) setMobileSidebarOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileSidebarOpen, searchInputRef, setMobileSidebarOpen]);
}

/** The listing on screen is read again once uploads into its node or a file operation finish. */
export function useRefreshOnFileEvents(nodeIdFilter: string | null | undefined, refreshCurrentListing: () => Promise<unknown>) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Also while the upload dialog is open: the dropzone used to refresh
    // once per finished file instead, which for a dropped folder meant hundreds
    // of listings (each a remote readdir on an SFTP node).
    const onCompleted = (event: Event) => {
      if (nodeIdFilter && (event as CustomEvent<{ nodeId: string }>).detail.nodeId !== nodeIdFilter) return;
      clearTimeout(timer);
      timer = setTimeout(() => { void refreshCurrentListing(); }, 350);
    };
    window.addEventListener("storage-upload-completed", onCompleted);
    const onOperationCompleted = () => { clearTimeout(timer); timer = setTimeout(() => { void refreshCurrentListing(); }, 350); };
    window.addEventListener("file-operation-completed", onOperationCompleted);
    return () => { clearTimeout(timer); window.removeEventListener("storage-upload-completed", onCompleted); window.removeEventListener("file-operation-completed", onOperationCompleted); };
  }, [nodeIdFilter, refreshCurrentListing]);
}
