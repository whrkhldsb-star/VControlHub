"use client";

import { useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { FormField, InlineLoading, Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { DiffRowsList } from "./diff-rows-list";
import type { EditConflict } from "./use-edit-conflict";

/**
 * Somebody else saved the file while it was being edited. The typed text stays in the editor whatever is chosen
 * here; loading the other version is the one choice that drops it, and it asks first unless a copy was saved.
 * Saving over the other version is offered once its difference is on the screen, and only for the version shown.
 */
export function EditConflictDialog({ conflict, folderHref, onCompare, onOverwrite, onCopyNameChange, onSaveCopy, onLoadTheirs, onClose }: {
  conflict: EditConflict;
  folderHref: string;
  onCompare: () => void;
  onOverwrite: () => void;
  onCopyNameChange: (name: string) => void;
  onSaveCopy: () => void;
  onLoadTheirs: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [askLoad, setAskLoad] = useState(false);
  const { theirs, copy } = conflict;
  const busy = copy.status === "saving";
  const loadTheirs = () => (copy.status === "saved" ? onLoadTheirs() : setAskLoad(true));
  return (
    <>
      <Dialog
        open
        onClose={onClose}
        size="lg"
        busy={busy}
        closeOnBackdrop={false}
        title={t("textPreview.conflict.title")}
        description={t("textPreview.conflict.description")}
        footer={(
          <>
            <ActionButton variant="secondary" onClick={onClose} disabled={busy}>{t("textPreview.button.backToEdit")}</ActionButton>
            <ActionButton variant="warning" onClick={loadTheirs} disabled={busy}>{t("textPreview.conflict.loadTheirs")}</ActionButton>
          </>
        )}
      >
        <div className="space-y-4">
          <section>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-[var(--text-secondary)]">{t("textPreview.conflict.compareHint")}</p>
              <ActionButton size="sm" variant="secondary" onClick={onCompare} loading={theirs.status === "loading"}>
                {t(theirs.status === "ready" ? "textPreview.conflict.compareAgain" : "textPreview.conflict.compare")}
              </ActionButton>
            </div>
            {theirs.status === "loading" ? <InlineLoading className="mt-3" label={t("textPreview.loading")} /> : null}
            {theirs.status === "error" ? <Notice tone="danger" className="mt-3">{theirs.error}</Notice> : null}
            {theirs.status === "ready" ? (
              <>
                <p className="mt-3 text-xs text-[var(--text-muted)]">{t("textPreview.conflict.diffLegend")}</p>
                <DiffRowsList rows={theirs.rows} />
                {theirs.version ? (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm text-[var(--text-secondary)]">{t("textPreview.conflict.overwriteHint")}</p>
                    <ActionButton size="sm" variant="warning" onClick={onOverwrite} disabled={busy}>{t("textPreview.conflict.overwrite")}</ActionButton>
                  </div>
                ) : null}
              </>
            ) : null}
          </section>
          <section>
            <FormField label={t("textPreview.conflict.copyName")} htmlFor="edit-conflict-copy-name" hint={t("textPreview.conflict.copyHint")}
              error={copy.status === "error" ? copy.error : undefined}>
              <div className="flex flex-wrap gap-2">
                <input id="edit-conflict-copy-name" className={`${UI_INPUT} min-w-0 flex-1 font-mono`} value={conflict.copyName}
                  onChange={(event) => onCopyNameChange(event.target.value)} disabled={busy || copy.status === "saved"} />
                <ActionButton variant="primary" onClick={onSaveCopy} loading={busy} disabled={copy.status === "saved"}>
                  {t("textPreview.conflict.saveCopy")}
                </ActionButton>
              </div>
            </FormField>
            {copy.status === "saved" ? (
              <Notice tone="success" className="mt-3">
                <span>{t("textPreview.conflict.copySaved", { path: `/${copy.path}` })}</span>{" "}
                <ButtonLink href={folderHref} size="sm" variant="secondary">{t("textPreview.conflict.openFolder")}</ButtonLink>
              </Notice>
            ) : null}
          </section>
        </div>
      </Dialog>
      <ConfirmDialog
        open={askLoad}
        title={t("textPreview.conflict.loadConfirmTitle")}
        description={t("textPreview.conflict.loadConfirmBody")}
        cancelLabel={t("textPreview.button.backToEdit")}
        confirmLabel={t("textPreview.conflict.loadConfirm")}
        onCancel={() => setAskLoad(false)}
        onConfirm={() => {
          setAskLoad(false);
          onLoadTheirs();
        }}
      />
    </>
  );
}
