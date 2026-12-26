"use client";

/**
 * Config export and import, two cards at the end of the platform tab:
 * - export a .vch.json snapshot (sanitized unless an administrator asks for the full one);
 * - import one: choose the file → preview (dry run) → confirm.
 */

import { useI18n } from "@/lib/i18n/use-locale";
import type { ImportPreview } from "@/lib/system/config-schema";
import { UI_INPUT, UI_LABEL } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { Card } from "@/components/page-shell";
import { CheckboxField, FormField, FormGrid, Notice } from "@/components/ui-primitives";
import { useConfigExport } from "./use-config-export";
import { useConfigImport } from "./use-config-import";

/** Sum of what the previewed import will create, overwrite and leave alone. */
export function previewTotals(preview: Pick<ImportPreview, "summary">): { create: number; update: number; skip: number } {
  return Object.values(preview.summary).reduce(
    (total, counts) => ({ create: total.create + counts.create, update: total.update + counts.update, skip: total.skip + counts.skip }),
    { create: 0, update: 0, skip: 0 },
  );
}

function ConfigExportPanel({ settings, isPlatformAdmin }: {
  settings: ReturnType<typeof useConfigExport>;
  isPlatformAdmin: boolean;
}) {
  const { t } = useI18n();
  const {
    exporting, exportError, exportMode, setExportMode, exportScope, setExportScope,
    pendingFullExport, setPendingFullExport, stepUpPassword, setStepUpPassword, stepUpBusy,
    stepUpError, setStepUpError, handleExport, confirmFullExport,
  } = settings;

  // A choice of the export, as a tile: the radio, what it is and what it means.
  const choice = (name: string, checked: boolean, select: () => void, label: string, hint: string) => (
    <label data-tile data-selected={checked ? "" : undefined} className="flex cursor-pointer items-start gap-3 px-3 py-2 transition">
      <input type="radio" name={name} checked={checked} onChange={select} className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-[var(--text-primary)]">{label}</span>
        <span className="mt-0.5 block text-xs leading-5 text-[var(--text-muted)]">{hint}</span>
      </span>
    </label>
  );

  return (
    <Card as="section" id="system-config" padding="lg" title={t("systemConfig.export.title")} description={t("systemConfig.export.hint")}
      footer={<>
        {exportError ? <Notice tone="danger" compact className="w-full">{exportError}</Notice> : null}
        <ActionButton type="button" variant="primary" onClick={handleExport} disabled={exporting}>
          {exporting ? t("systemConfig.export.exporting") : t("systemConfig.export.button")}
        </ActionButton>
      </>}>
      <div className="space-y-3">
        {/* The current customer, or the whole platform (administrators). */}
        <div className="grid gap-3 sm:grid-cols-2">
          {choice("exportScope", exportScope === "team", () => setExportScope("team"), t("systemConfig.export.scopeTeam"), t("systemConfig.export.scopeTeamHint"))}
          {isPlatformAdmin && choice("exportScope", exportScope === "global", () => setExportScope("global"), t("systemConfig.export.scopeGlobal"), t("systemConfig.export.scopeGlobalHint"))}
        </div>
        {/* With or without secrets: administrators only; everybody else exports the standard file. */}
        {isPlatformAdmin && (
          <div className="grid gap-3 sm:grid-cols-2">
            {choice("exportMode", exportMode === "standard", () => setExportMode("standard"), t("systemConfig.export.modeStandard"), t("systemConfig.export.modeStandardHint"))}
            {choice("exportMode", exportMode === "full", () => setExportMode("full"), t("systemConfig.export.modeFull"), t("systemConfig.export.modeFullHint"))}
          </div>
        )}
        {exportMode === "full" && <Notice tone="warning" compact>{t("systemConfig.export.fullWarning")}</Notice>}
      </div>
      <Dialog
        open={pendingFullExport !== null}
        onClose={() => { if (!stepUpBusy) setPendingFullExport(null); }}
        busy={stepUpBusy}
        closeOnBackdrop={false}
        title={t("systemConfig.export.stepUp.title")}
        description={t("systemConfig.export.stepUp.desc")}
        footer={<>
          <ActionButton type="button" variant="secondary" disabled={stepUpBusy} onClick={() => setPendingFullExport(null)}>
            {t("common.cancel")}
          </ActionButton>
          <ActionButton type="button" variant="warning" loading={stepUpBusy} disabled={!stepUpPassword || stepUpBusy} onClick={() => void confirmFullExport()}>
            {t("systemConfig.export.stepUp.confirm")}
          </ActionButton>
        </>}
      >
        <form
          className="space-y-3"
          onSubmit={(event) => { event.preventDefault(); void confirmFullExport(); }}
        >
          <FormField label={t("systemConfig.export.stepUp.password")} htmlFor="system-export-step-up-password">
            <input
              id="system-export-step-up-password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={stepUpPassword}
              onChange={(event) => { setStepUpPassword(event.target.value); setStepUpError(null); }}
              className={UI_INPUT}
            />
          </FormField>
          {stepUpError ? <Notice tone="danger" compact>{stepUpError}</Notice> : null}
        </form>
      </Dialog>
    </Card>
  );
}

export function SystemConfigSection({
  isPlatformAdmin = false,
  pendingSettings = 0,
  onSettingsImported,
}: {
  /**
   * Built-in `admin` role. Config import and the cross-team / secret-bearing
   * export modes are refused by the API for anyone else (a direct `user:manage`
   * grant is enough to open this tab), so those controls are not offered.
   */
  isPlatformAdmin?: boolean;
  pendingSettings?: number;
  onSettingsImported?: () => void;
}) {
  const { t } = useI18n();
  const settings = useConfigExport();
  const { backupState, setBackupState, backupError, setBackupError, handleBackupExport } = settings;
  const {
    selectedFile, fileError,
    overwrite, setOverwrite, importUsers, setImportUsers, importSettings, setImportSettings,
    previewing, preview, executing, result, importError, confirmingImport, setConfirmingImport,
    invalidatePreview, stageLabel, handleFileSelect, handlePreview, handleExecute,
  } = useConfigImport({ onSettingsImported, onPreviewed: () => setBackupState("idle") });

  const canPreview = Boolean(selectedFile && !fileError);

  return (
    <>
      <ConfigExportPanel settings={settings} isPlatformAdmin={isPlatformAdmin} />

      {/* Import writes the global RBAC catalog, so it is platform-admin only and the API refuses everyone else. */}
      {isPlatformAdmin && (
        <Card as="section" padding="lg" title={t("systemConfig.import.title")}
          footer={canPreview || preview ? <>
            {canPreview ? (
              <ActionButton type="button" variant={preview ? "secondary" : "primary"} onClick={handlePreview} disabled={previewing || executing}>
                {previewing ? t("systemConfig.import.previewing") : t("systemConfig.import.previewButton")}
              </ActionButton>
            ) : null}
            {preview ? (
              <ActionButton type="button" variant="primary" onClick={() => { setBackupError(null); setConfirmingImport(true); }}
                disabled={executing || preview.totalRecords === 0 || preview.issues?.some((issue) => issue.blocking)}>
                {executing ? t("systemConfig.import.executing") : t("systemConfig.import.executeButton")}
              </ActionButton>
            ) : null}
          </> : undefined}>
          <div className="space-y-4">
            <FormGrid>
              <FormField label={t("systemConfig.import.fileLabel")} htmlFor="system-config-import-file" error={fileError}>
                <input id="system-config-import-file" type="file" accept=".json" onChange={handleFileSelect} disabled={executing} className={UI_INPUT} />
              </FormField>
            </FormGrid>

            {canPreview && (
              <fieldset className="space-y-3">
                <legend className={UI_LABEL}>{t("systemConfig.import.options")}</legend>
                <CheckboxField label={t("systemConfig.import.overwrite")} hint={t("systemConfig.import.overwriteHint")} checked={overwrite} disabled={executing}
                  onChange={(e) => { invalidatePreview(); setOverwrite(e.target.checked); }} />
                <CheckboxField label={t("systemConfig.import.importUsers")} hint={t("systemConfig.import.importUsersHint")} checked={importUsers} disabled={executing}
                  onChange={(e) => { invalidatePreview(); setImportUsers(e.target.checked); }} />
                <CheckboxField label={t("systemConfig.import.importSettings")} hint={t("systemConfig.import.importSettingsHint")} checked={importSettings} disabled={executing}
                  onChange={(e) => { invalidatePreview(); setImportSettings(e.target.checked); }} />
              </fieldset>
            )}

            {preview && (
              <div data-inset className="space-y-2 p-3">
                <h3 className="ui-title-group">{t("systemConfig.import.preview.title")}</h3>
                <p className="text-sm text-[var(--text-secondary)]">{t("systemConfig.import.preview.totalRecords", { count: preview.totalRecords })}</p>
                <div className="space-y-1">
                  {Object.entries(preview.summary).map(([table, counts]) => (
                    <div key={table} className="flex justify-between gap-3 text-xs text-[var(--text-primary)]">
                      <span>{t(table)}</span>
                      <span className="text-[var(--text-secondary)]">
                        {t("systemConfig.import.preview.counts", { create: counts.create, update: counts.update, skip: counts.skip })}
                      </span>
                    </div>
                  ))}
                </div>
                {preview.issues?.map((issue) => (
                  <Notice tone={issue.blocking ? "danger" : "warning"} compact key={issue.table + ":" + issue.id + ":" + issue.reason}>
                    {t(`systemConfig.import.preview.table.${issue.table}`)} · {issue.name ?? issue.id} · {issue.text ?? t(issue.reason)}
                    {issue.ownerMismatch && ` (${issue.ownerMismatch.incoming ?? t("monitoringPage.field.platform")} ≠ ${issue.ownerMismatch.existing ?? t("monitoringPage.field.platform")})`}
                    {issue.replacementId && ` → ${issue.replacementId}`}
                  </Notice>
                ))}
                {preview.warnings.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-[var(--warning)]">{t("systemConfig.import.preview.warnings")}</p>
                    {preview.warnings.map((w, i) => <p key={i} className="text-xs text-[var(--warning)]">{t(w)}</p>)}
                  </div>
                )}
              </div>
            )}

            {result && (
              <Notice tone="success">
                {t("systemConfig.import.result.success", { created: result.created, updated: result.updated, skipped: result.skipped })}
              </Notice>
            )}

            {importError && (
              <Notice tone="danger" data-testid="system-import-failure">
                <p>{importError.message}</p>
                {importError.stage ? <p className="mt-1">{t("systemConfig.import.error.stage", { stage: stageLabel(importError.stage) })}</p> : null}
                {importError.reason ? <p className="mt-1">{t("systemConfig.import.error.reason", { reason: importError.reason })}</p> : null}
              </Notice>
            )}
          </div>

            {preview ? (() => {
              const totals = previewTotals(preview);
              return (
                <ConfirmDialog
                  open={confirmingImport}
                  title={t("systemConfig.import.confirm.title")}
                  confirmVariant={overwrite && totals.update > 0 ? "danger-solid" : "primary"}
                  description={<>
                    <span className="block">{t("systemConfig.import.confirm.counts", totals)}</span>
                    {importSettings && pendingSettings > 0 && (
                      <strong className="mt-2 block text-[var(--danger)]">
                        {t("systemConfig.import.confirm.discardDrafts", { count: pendingSettings })}
                      </strong>
                    )}
                    <strong className="mt-2 block font-semibold text-[var(--text-primary)]">
                      {overwrite
                        ? t("systemConfig.import.confirm.overwriteOn", { update: totals.update })
                        : t("systemConfig.import.confirm.overwriteOff")}
                    </strong>
                    <span className="mt-3 flex flex-wrap items-center gap-2">
                      <ActionButton type="button" size="sm" variant="secondary" loading={backupState === "exporting"} disabled={executing} onClick={() => void handleBackupExport()}>
                        {t("systemConfig.import.confirm.backupFirst")}
                      </ActionButton>
                      <span className="text-xs text-[var(--text-muted)]">
                        {backupState === "done" ? t("systemConfig.import.confirm.backupDone") : t("systemConfig.import.confirm.backupHint")}
                      </span>
                    </span>
                  </>}
                  cancelLabel={t("common.cancel")}
                  confirmLabel={t("systemConfig.import.executeButton")}
                  busy={executing}
                  error={backupError}
                  closeOnBackdrop={false}
                  onCancel={() => { if (!executing) setConfirmingImport(false); }}
                  onConfirm={() => void handleExecute()}
                />
              );
            })() : null}
        </Card>
      )}
    </>
  );
}
