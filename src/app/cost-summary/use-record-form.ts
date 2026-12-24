"use client";

import { useEffect, useRef, useState } from "react";

import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";

/**
 * What the two record forms of the cost page do alike around their draft: they open when asked, or while there is a
 * draft; an edit started from a card below brings the form into view; a refusal is said by the Save button; and
 * leaving a changed draft asks first.
 */
export function useRecordForm({ canManage, editingId, dirty, onReset }: {
  canManage: boolean;
  /** The record being changed, or null while a new one is made. */
  editingId: string | null;
  /** The draft holds something that would be lost. */
  dirty: boolean;
  /** Empties the draft. */
  onReset: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLFormElement>(null);
  const reveal = useRef(false);
  useEffect(() => {
    if (!editingId || !reveal.current) return;
    reveal.current = false;
    ref.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, [editingId]);
  const close = () => {
    onReset();
    setCreating(false);
    setError(null);
  };
  const { requestDiscard, requestAction, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: close, onDiscardAndLeave: close });
  return {
    ref, creating, error, setError, close, requestDiscard, requestAction, discardDialog,
    open: canManage && (creating || editingId !== null || dirty),
    startCreate: () => setCreating(true),
    /** A new record was made: the form closes unless a next one is being typed. */
    created: () => setCreating(false),
    /** Called with the edit that starts: once the form shows it, it comes into view. */
    revealEdit: () => {
      reveal.current = true;
      setError(null);
    },
  };
}
