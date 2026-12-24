"use client";

import type { ReactNode, RefObject } from "react";

import { ActionButton } from "@/components/action-button";
import { EmptyState } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

type RecordForm = {
  title: string;
  submitLabel: string;
  submitting: boolean;
  error: string | null;
  onSubmit: () => void;
  onCancel: () => void;
  /** Wraps the fields and the buttons, e.g. to lock them while an edit is sent. */
  wrap?: (content: ReactNode) => ReactNode;
  discardDialog: ReactNode;
  children: ReactNode;
};

/**
 * The frame both record panels of the cost page share: title and commands, the form a record is made or changed in
 * (open only when asked), what the panel says beside it, and the records as cards, or what to do when there are none.
 */
export function CostRecordPanel({ title, description, actions, dialog, formRef, form, notice, empty, children, footer }: {
  title: string;
  description: string;
  actions?: ReactNode;
  /** The confirmation of a delete. */
  dialog: ReactNode;
  formRef: RefObject<HTMLFormElement | null>;
  form: RecordForm | null;
  notice?: ReactNode;
  /** Shown instead of the cards when there are none. */
  empty: { title: string; text: string } | null;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const fields = form ? (
    <>
      <h3 className="ui-title-group">{form.title}</h3>
      {form.children}
      {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
      <div className="flex flex-wrap gap-2">
        <ActionButton type="submit" variant="primary" loading={form.submitting}>{form.submitLabel}</ActionButton>
        <ActionButton type="button" variant="secondary" onClick={form.onCancel}>{t("costPage.cancelEdit")}</ActionButton>
      </div>
    </>
  ) : null;
  return (
    <section data-card className="p-5">
      {dialog}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="ui-title-section">{title}</h2>
          <p className="mt-1 text-xs text-[var(--text-muted)]">{description}</p>
        </div>
        {actions}
      </div>
      {form ? (
        <form
          ref={formRef}
          className="mt-4 flex scroll-mt-24 flex-col gap-3"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            form.onSubmit();
          }}
        >
          {form.wrap ? form.wrap(fields) : fields}
          {form.discardDialog}
        </form>
      ) : null}
      {notice}
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        {empty ? (
          <div className="md:col-span-2">
            <EmptyState title={empty.title} text={empty.text} />
          </div>
        ) : children}
      </div>
      {footer}
    </section>
  );
}
