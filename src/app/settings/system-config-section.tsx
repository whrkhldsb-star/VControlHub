"use client";

/**
 * System config export/import UI
 *
 * Embedded under the settings advanced tab. Supports:
 * - One-click .vch.json config snapshot export (sanitized)
 * - Upload config file → preview import (dryRun) → confirm import
 */

import { useRef } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import type { ImportPreview } from "@/lib/system/config-schema";
import { UI_INPUT } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { FormField, Notice } from "@/components/ui-primitives";
import { useConfigExport } from "./use-config-export";
import { useConfigImport } from "./use-config-import";

/** Sum of what the previewed import will create, overwrite and leave alone. */
export function previewTotals(preview: Pick<ImportPreview, "summary">): { create: number; update: number; skip: number } {
  return Object.values(preview.summary).reduce(
    (total, counts) => ({ create: total.create + counts.create, update: total.update + counts.update, skip: total.skip + counts.skip }),
    { create: 0, update: 0, skip: 0 },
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    exporting, exportError, backupState, setBackupState, backupError, setBackupError,
    exportMode, setExportMode, exportScope, setExportScope,
    pendingFullExport, setPendingFullExport, stepUpPassword, setStepUpPassword, stepUpBusy, stepUpError, setStepUpError,
    handleBackupExport, handleExport, confirmFullExport,
  } = useConfigExport();
  const {
    selectedFile, selectedFileName, fileError,
    overwrite, setOverwrite, importUsers, setImportUsers, importSettings, setImportSettings,
    previewing, preview, executing, result, importError, confirmingImport, setConfirmingImport,
    invalidatePreview, stageLabel, handleFileSelect, handlePreview, handleExecute,
  } = useConfigImport({ onSettingsImported, onPreviewed: () => setBackupState("idle") });

  // ── Render ───────────────────────────────────────────────

  return (
    <div className="space-y-4 border-t border-[var(--border)] py-4">
      {/* Title */}
      <div>
        <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.eyebrow")}</span>
        <h3 className="ui-title-section mt-0.5">{t("systemConfig.title")}</h3>
        <p className="text-sm text-[var(--text-secondary)] mt-1">{t("systemConfig.description")}</p>
      </div>

      {/* Export area */}
      <div className="space-y-2">
        <h4 className="ui-title-group">{t("systemConfig.export.title")}</h4>
        <p className="text-xs text-[var(--text-secondary)]">{t("systemConfig.export.hint")}</p>

        {/* Export scope: team (default) vs platform global (admin) */}
        <div className="flex flex-col gap-2 py-1">
          <label className="flex items-start gap-2.5 text-sm cursor-pointer">
            <input
              type="radio"
              name="exportScope"
              value="team"
              checked={exportScope === "team"}
              onChange={() => setExportScope("team")}
              className="mt-0.5 accent-[var(--accent)]"
            />
            <div className="flex flex-col">
              <span className="text-[var(--text-primary)] font-medium">{t("systemConfig.export.scopeTeam")}</span>
              <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.export.scopeTeamHint")}</span>
            </div>
          </label>
          {isPlatformAdmin && (
          <label className="flex items-start gap-2.5 text-sm cursor-pointer">
            <input
              type="radio"
              name="exportScope"
              value="global"
              checked={exportScope === "global"}
              onChange={() => setExportScope("global")}
              className="mt-0.5 accent-[var(--accent)]"
            />
            <div className="flex flex-col">
              <span className="text-[var(--text-primary)] font-medium">{t("systemConfig.export.scopeGlobal")}</span>
              <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.export.scopeGlobalHint")}</span>
            </div>
          </label>
          )}
        </div>

        {/* Export mode selection — standard only unless platform admin */}
        {isPlatformAdmin && (
        <div className="flex flex-col gap-2 py-1">
          <label className="flex items-start gap-2.5 text-sm cursor-pointer">
            <input
              type="radio"
              name="exportMode"
              value="standard"
              checked={exportMode === "standard"}
              onChange={() => setExportMode("standard")}
              className="mt-0.5 accent-[var(--accent)]"
            />
            <div className="flex flex-col">
              <span className="text-[var(--text-primary)] font-medium">{t("systemConfig.export.modeStandard")}</span>
              <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.export.modeStandardHint")}</span>
            </div>
          </label>
          <label className="flex items-start gap-2.5 text-sm cursor-pointer">
            <input
              type="radio"
              name="exportMode"
              value="full"
              checked={exportMode === "full"}
              onChange={() => setExportMode("full")}
              className="mt-0.5 accent-[var(--accent)]"
            />
            <div className="flex flex-col">
              <span className="text-[var(--text-primary)] font-medium">{t("systemConfig.export.modeFull")}</span>
              <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.export.modeFullHint")}</span>
            </div>
          </label>
        </div>
        )}

        {exportMode === "full" && (
          <Notice tone="warning" compact>
            {t("systemConfig.export.fullWarning")}
          </Notice>
        )}

        <ActionButton type="button" variant="primary"
          onClick={handleExport}
          disabled={exporting}>
          {exporting ? t("systemConfig.export.exporting") : t("systemConfig.export.button")}
        </ActionButton>
        {exportError && (
          <p className="text-sm text-[var(--danger)] light:text-[var(--danger)]">{exportError}</p>
        )}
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

      {/* Divider + import: import writes the global RBAC catalog, so it is
          platform-admin only and the API refuses everyone else. */}
      {isPlatformAdmin && (
      <>
      <hr className="border-[var(--border)]" />

      <div className="space-y-3">
        <h4 className="ui-title-group">{t("systemConfig.import.title")}</h4>

        {/* File selection */}
        <div className="space-y-1">
          <label htmlFor="system-config-import-file" className="ui-label">
            {t("systemConfig.import.fileLabel")}
          </label>
          <input
            id="system-config-import-file"
            ref={fileInputRef}
            type="file"
            accept=".json"
            onChange={handleFileSelect}
            disabled={executing}
            data-action-button data-variant="primary" className="w-full"
          />
          {selectedFileName && (
            <p className="text-xs text-[var(--text-secondary)]">{selectedFileName}</p>
          )}
          {fileError && (
            <p className="text-sm text-[var(--danger)] light:text-[var(--danger)]">{fileError}</p>
          )}
        </div>

        {/* Options */}
        {selectedFile && !fileError && (
          <div className="space-y-2 p-3 rounded-lg bg-[var(--surface-elevated)]">
            <span className="text-sm font-medium text-[var(--text-primary)]">{t("systemConfig.import.options")}</span>

            <label className="flex items-center gap-2 text-sm text-[var(--text-primary)]">
              <input type="checkbox" checked={overwrite} disabled={executing} onChange={(e) => { invalidatePreview(); setOverwrite(e.target.checked); }} className="accent-[var(--accent)]" />
              {t("systemConfig.import.overwrite")}
              <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.import.overwriteHint")}</span>
            </label>

            <label className="flex items-center gap-2 text-sm text-[var(--text-primary)]">
              <input type="checkbox" checked={importUsers} disabled={executing} onChange={(e) => { invalidatePreview(); setImportUsers(e.target.checked); }} className="accent-[var(--accent)]" />
              {t("systemConfig.import.importUsers")}
              <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.import.importUsersHint")}</span>
            </label>

            <label className="flex items-center gap-2 text-sm text-[var(--text-primary)]">
              <input type="checkbox" checked={importSettings} disabled={executing} onChange={(e) => { invalidatePreview(); setImportSettings(e.target.checked); }} className="accent-[var(--accent)]" />
              {t("systemConfig.import.importSettings")}
              <span className="text-xs text-[var(--text-muted)]">{t("systemConfig.import.importSettingsHint")}</span>
            </label>

            {/* Preview button */}
            <ActionButton type="button" variant="secondary"
              onClick={handlePreview}
              disabled={previewing || executing}>
              {previewing ? t("systemConfig.import.previewing") : t("systemConfig.import.previewButton")}
            </ActionButton>
          </div>
        )}

        {/* Preview result */}
        {preview && (
          <div data-tile className="space-y-2 p-3">
            <h5 className="text-sm font-medium text-[var(--text-primary)]">{t("systemConfig.import.preview.title")}</h5>
            <p className="text-sm text-[var(--text-secondary)]">
              {t("systemConfig.import.preview.totalRecords", { count: preview.totalRecords })}
            </p>

            {/* Table as a compact list */}
            <div className="space-y-1">
              {Object.entries(preview.summary).map(([table, counts]) => (
                <div key={table} className="flex justify-between text-xs text-[var(--text-primary)]">
                  <span>{t(table)}</span>
                  <span className="text-[var(--text-secondary)]">
                    {t("systemConfig.import.preview.counts", { create: counts.create, update: counts.update, skip: counts.skip })}
                  </span>
                </div>
              ))}
            </div>

            {/* Warnings */}
            {preview.issues?.map((issue) => (
              <Notice tone={issue.blocking ? "danger" : "warning"} compact key={issue.table + ":" + issue.id + ":" + issue.reason}>
                {t(`systemConfig.import.preview.table.${issue.table}`)} · {issue.name ?? issue.id} · {issue.text ?? t(issue.reason)}
                {issue.ownerMismatch && ` (${issue.ownerMismatch.incoming ?? t("monitoringPage.field.platform")} ≠ ${issue.ownerMismatch.existing ?? t("monitoringPage.field.platform")})`}
                {issue.replacementId && ` → ${issue.replacementId}`}
              </Notice>
            ))}
            {preview.warnings.length > 0 && (
              <div className="space-y-1 mt-2">
                <span className="text-xs font-medium text-[var(--warning)] light:text-[var(--warning)]">
                  {t("systemConfig.import.preview.warnings")}
                </span>
                {preview.warnings.map((w, i) => (
                  <p key={i} className="text-xs text-[var(--warning)]">{t(w)}</p>
                ))}
              </div>
            )}

            {/* Confirm import button */}
            <ActionButton type="button" variant="primary"
              onClick={() => { setBackupError(null); setConfirmingImport(true); }}
              disabled={executing || preview.totalRecords === 0 || preview.issues?.some((issue) => issue.blocking)} className="mt-2"
            >
              {executing ? t("systemConfig.import.executing") : t("systemConfig.import.executeButton")}
            </ActionButton>
          </div>
        )}

        {/* Import result */}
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
      </div>
      </>
      )}
    </div>
  );
}
