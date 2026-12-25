import { useCallback, useEffect, useRef, useState } from "react";

/** The id of the button in a list page's header that opens the form for a new entry. */
export const NEW_ENTRY_BUTTON = "list-new-entry";

/** The id of the control on an entry (the button of its menu, or "Edit" itself) that opens the form for it. */
export const entryControlId = (id: string) => `list-entry-${id}`;

/**
 * The one form of a list page: open for a new entry (`editing` is null) or for the entry it changes. It is brought
 * into view when it opens. When it closes, the focus goes back to what opened it, found by its id: that button may
 * have been drawn anew meanwhile, and a menu's item is gone.
 */
export function useListEditor<T extends { id: string }>() {
  const [{ open, editing }, setState] = useState<{ open: boolean; editing: T | null }>({ open: false, editing: null });
  const panelRef = useRef<HTMLDivElement>(null);
  const openedBy = useRef<string | null>(null);

  useEffect(() => {
    if (open) {
      panelRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      return;
    }
    if (openedBy.current === null) return;
    (document.getElementById(openedBy.current) ?? document.getElementById(NEW_ENTRY_BUTTON))?.focus();
    openedBy.current = null;
  }, [open, editing]);

  const openNew = useCallback(() => {
    openedBy.current = NEW_ENTRY_BUTTON;
    setState({ open: true, editing: null });
  }, []);
  const openEdit = useCallback((entry: T) => {
    openedBy.current = entryControlId(entry.id);
    setState({ open: true, editing: entry });
  }, []);
  const close = useCallback(() => setState({ open: false, editing: null }), []);
  return { open, editing, panelRef, openNew, openEdit, close };
}
