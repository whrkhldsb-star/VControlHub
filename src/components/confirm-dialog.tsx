"use client";

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { ActionButton, type ActionButtonVariant } from "@/components/action-button";
import { ModalShell } from "@/components/modal-shell";
import { Notice } from "@/components/ui-primitives";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

type ConfirmDialogProps = {
  open: boolean;
  title: ReactNode;
  description?: ReactNode;
  cancelLabel: ReactNode;
  confirmLabel: ReactNode;
  /** The confirm button's words while busy ("Deleting…"); the spinner alone otherwise. */
  busyLabel?: ReactNode;
  confirmVariant?: ActionButtonVariant;
  onCancel: () => void;
  /**
   * Returning a promise keeps the dialog busy until it settles: confirm shows progress, while cancel, Escape and
   * the backdrop wait. A rejection is shown in the dialog, which stays open; close it from here on success.
   */
  onConfirm: () => unknown;
  /** Busy for a reason the dialog does not own (an action started elsewhere). */
  busy?: boolean;
  closeOnBackdrop?: boolean;
  /** An error the caller words; shown in place of the one a rejected `onConfirm` left. */
  error?: ReactNode;
  /** What a rejection without a message of its own says (default: the generic "request failed"). */
  errorFallback?: string;
  ariaLabel?: string;
  /** Attached to the cancel button and focused on open (the safe default for destructive actions). */
  cancelButtonRef?: RefObject<HTMLButtonElement | null>;
};

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as PromiseLike<unknown>).then === "function";
}

export function ConfirmDialog({
  open,
  title,
  description,
  cancelLabel,
  confirmLabel,
  busyLabel,
  confirmVariant = "danger-solid",
  onCancel,
  onConfirm,
  busy = false,
  closeOnBackdrop = true,
  error,
  errorFallback,
  ariaLabel,
  cancelButtonRef,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const isDanger = confirmVariant === "danger" || confirmVariant === "danger-solid";
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The click that started the action is still settling: a second one must not run it again.
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Opened again, the dialog starts without the last attempt's error.
  const [shownOpen, setShownOpen] = useState(open);
  if (shownOpen !== open) {
    setShownOpen(open);
    if (open) setFailure(null);
  }
  const locked = busy || pending;

  const cancel = () => {
    if (!locked) onCancel();
  };
  const confirm = () => {
    if (locked || running.current) return;
    setFailure(null);
    const outcome = onConfirm();
    if (!isPromiseLike(outcome)) return;
    running.current = true;
    setPending(true);
    void Promise.resolve(outcome).then(
      () => undefined,
      (cause: unknown) => {
        if (mounted.current) setFailure(getErrorMessage(cause, errorFallback ?? t("common.requestFailed")));
      },
    ).finally(() => {
      running.current = false;
      if (mounted.current) setPending(false);
    });
  };
  const shownError = error || failure;

  return (
    <ModalShell
      size="md" placement="sheet"
      open={open}
      onClose={cancel}
      {...(ariaLabel ? { label: ariaLabel } : { labelledBy: titleId })}
      initialFocusRef={cancelButtonRef}
      closeOnBackdrop={closeOnBackdrop}
      busy={locked}
      as="section"
    >
        <div className="flex items-start gap-3">
          <span aria-hidden="true" className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${isDanger ? "bg-[var(--danger-bg)] text-[var(--danger)]" : "bg-[var(--warning-bg)] text-[var(--warning)]"}`}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
          </span>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="ui-title-dialog">{title}</h2>
            {description ? <div className="mt-1.5 text-sm leading-6 text-[var(--text-secondary)]">{description}</div> : null}
          </div>
        </div>
        {shownError ? <Notice tone="danger" compact className="mt-3">{shownError}</Notice> : null}
        <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <ActionButton ref={cancelButtonRef} type="button" variant="secondary" onClick={cancel} disabled={locked}>
            {cancelLabel}
          </ActionButton>
          <ActionButton type="button" variant={confirmVariant} onClick={confirm} loading={locked}>
            {locked && busyLabel ? busyLabel : confirmLabel}
          </ActionButton>
        </div>
    </ModalShell>
  );
}
