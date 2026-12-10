"use client";

/**
 * TR-042: System config export/import UI
 *
 * Embedded under the settings advanced tab. Supports:
 * - One-click .vch.json config snapshot export (sanitized)
 * - Upload config file → preview import (dryRun) → confirm import
 */

import { useEffect, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { CONFIG_MAX_FILE_BYTES, EXPORT_SCHEMA_VERSION } from "@/lib/system/config-format";
import type { ExportFile, ImportPreview } from "@/lib/system/config-schema";
import { getErrorMessage, readRefusal } from "@/lib/http/error-message";
import { formatBytes } from "@/lib/format/bytes";
import { UI_INPUT } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { FormField, Notice } from "@/components/ui-primitives";
import { ApiError } from "@/lib/http/api-client-error";

/** A full export waiting for the password that releases it: where it goes and under which file name. */
type PendingFullExport = { scope: "team" | "global"; prefix: string; purpose: "export" | "backup" };

/** A failed preview or import: the sentence, the step it stopped at and the server's reason when it gave one. */
type ImportFailure = { message: string; stage?: string; reason?: string };

/** Codes the import API answers with; shown raw they told an administrator nothing. */
const IMPORT_ERROR_KEYS: Record<string, string> = {
  IMPORT_PREVIEW_FAILED: "systemConfig.import.error.previewFailed",
  IMPORT_ROLLED_BACK: "systemConfig.import.error.rolledBack",
  IMPORT_FAILED: "systemConfig.import.error.failed",
  IMPORT_PARTIAL_FAILURE: "systemConfig.import.error.partial",
};

/** Table names the preview already translates, under the name the import reports them by. */
const STAGE_TABLE_ALIASES: Record<string, string> = { userStorageAccess: "storageAccess", userServerAccess: "serverAccess" };

/** Sum of what the previewed import will create, overwrite and leave alone. */
export function previewTotals(preview: Pick<ImportPreview, "summary">): { create: number; update: number; skip: number } {
  return Object.values(preview.summary).reduce(
    (total, counts) => ({ create: total.create + counts.create, update: total.update + counts.update, skip: total.skip + counts.skip }),
    { create: 0, update: 0, skip: 0 },
  );
}

export function SystemConfigSection({
  isPlatformAdmin = false,
  onSettingsImported,
}: {
  /**
   * Built-in `admin` role. Config import and the cross-team / secret-bearing
   * export modes are refused by the API for anyone else (a direct `user:manage`
   * grant is enough to open this tab), so those controls are not offered.
   */
  isPlatformAdmin?: boolean;
  onSettingsImported?: () => void;
}) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<ExportFile | null>(null);
  const [selectedFileName, setSelectedFileName] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);

  // Off by default: replacing existing users, servers and settings is the destructive choice and has to be made.
  const [overwrite, setOverwrite] = useState(false);
  const [importUsers, setImportUsers] = useState(true);
  const [importSettings, setImportSettings] = useState(true);

  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);

  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<{ created: number; updated: number; skipped: number } | null>(null);
  const [importError, setImportError] = useState<ImportFailure | null>(null);
  const [confirmingImport, setConfirmingImport] = useState(false);
  const [backupState, setBackupState] = useState<"idle" | "exporting" | "done">("idle");
  const [backupError, setBackupError] = useState<string | null>(null);

  const [exportMode, setExportMode] = useState<"standard" | "full">("standard");
  const [exportScope, setExportScope] = useState<"team" | "global">("team");
  // A full export takes the current password again (the API refuses it without): asked for in a dialog.
  const [pendingFullExport, setPendingFullExport] = useState<PendingFullExport | null>(null);
  const [stepUpPassword, setStepUpPassword] = useState("");
  const [stepUpBusy, setStepUpBusy] = useState(false);
  const [stepUpError, setStepUpError] = useState<string | null>(null);
  const readerRef = useRef<FileReader | null>(null);
  const previewRequest = useRef<AbortController | null>(null);
  const executingRef = useRef(false);

  const invalidatePreview = () => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    setPreview(null);
    setPreviewing(false);
    setImportError(null);
    setResult(null);
  };

  useEffect(() => () => {
    readerRef.current?.abort();
    readerRef.current = null;
    previewRequest.current?.abort();
    previewRequest.current = null;
  }, []);

  /** The server's code as a sentence, with the failing step and its reason when the answer carries them. */
  function describeImportFailure(err: unknown, fallbackKey: string): ImportFailure {
    const body = err instanceof ApiError ? err.body : null;
    const code = typeof body?.error === "string" ? body.error : err instanceof Error ? err.message : "";
    const failure = body?.failure && typeof body.failure === "object" ? body.failure as { stage?: unknown; reason?: unknown } : null;
    const known = IMPORT_ERROR_KEYS[code];
    return {
      message: known ? t(known) : getErrorMessage(err, t(fallbackKey)),
      ...(typeof failure?.stage === "string" ? { stage: failure.stage } : {}),
      ...(typeof failure?.reason === "string" && failure.reason ? { reason: failure.reason } : {}),
    };
  }

  function stageLabel(stage: string): string {
    const own = `systemConfig.import.stage.${stage}`;
    const ownLabel = t(own);
    if (ownLabel !== own) return ownLabel;
    const table = `systemConfig.import.preview.table.${STAGE_TABLE_ALIASES[stage] ?? stage}`;
    const tableLabel = t(table);
    return tableLabel !== table ? tableLabel : stage;
  }

  // ── Export ──────────────────────────────────────────────

  async function downloadExport(mode: "standard" | "full", scope: "team" | "global", prefix: string, currentPassword?: string) {
    // Export returns a file body — use raw Response mode (default csrfFetch auto-parses JSON). A full export is a
    // POST that carries the current password: the API refuses it as a link.
    const request = mode === "full"
      ? {
        url: "/api/system/export",
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "full", scope, currentPassword: currentPassword ?? "" }),
        },
      }
      : { url: `/api/system/export?mode=standard&scope=${scope}`, init: { method: "GET" } };
    const res = await csrfFetch<Response>(request.url, { ...request.init, raw: true });
    // Taken as it comes, a refusal is not thrown: quote its sentence, which used to be dropped.
    if (!res.ok) throw new Error((await readRefusal(res)) || t("systemConfig.export.error"));
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${prefix}-${scope}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function askForPassword(pending: PendingFullExport) {
    setStepUpPassword("");
    setStepUpError(null);
    setPendingFullExport(pending);
  }

  /** One click before an import: the whole platform's current configuration, in the export mode chosen above. */
  async function handleBackupExport() {
    if (exportMode === "full") {
      askForPassword({ scope: "global", prefix: "vch-config-backup", purpose: "backup" });
      return;
    }
    setBackupState("exporting");
    setBackupError(null);
    try {
      await downloadExport(exportMode, "global", "vch-config-backup");
      setBackupState("done");
    } catch (err) {
      setBackupError(getErrorMessage(err, t("systemConfig.export.error")));
      setBackupState("idle");
    }
  }

  async function handleExport() {
    if (exportMode === "full") {
      askForPassword({ scope: exportScope, prefix: "vch-config", purpose: "export" });
      return;
    }
    setExporting(true);
    setExportError(null);
    try {
      await downloadExport(exportMode, exportScope, "vch-config");
    } catch (err) {
      setExportError(getErrorMessage(err, t("systemConfig.export.error")));
    } finally {
      setExporting(false);
    }
  }

  /** The password was given: the full export runs; a refusal stays in the dialog, where the password is corrected. */
  async function confirmFullExport() {
    if (!pendingFullExport || stepUpBusy || !stepUpPassword) return;
    const pending = pendingFullExport;
    setStepUpBusy(true);
    setStepUpError(null);
    if (pending.purpose === "backup") setBackupState("exporting");
    try {
      await downloadExport("full", pending.scope, pending.prefix, stepUpPassword);
      setPendingFullExport(null);
      setStepUpPassword("");
      if (pending.purpose === "backup") setBackupState("done");
    } catch (err) {
      setStepUpError(getErrorMessage(err, t("systemConfig.export.error")));
      if (pending.purpose === "backup") setBackupState("idle");
    } finally {
      setStepUpBusy(false);
    }
  }

  // ── File selection ───────────────────────────────────────

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    if (executingRef.current) return;
    readerRef.current?.abort();
    readerRef.current = null;
    invalidatePreview();
    setSelectedFile(null);
    setFileError(null);
    const file = e.target.files?.[0];
    setSelectedFileName(file?.name ?? "");
    if (!file) return;
    // Leave room for the options sent alongside the file.
    if (file.size > CONFIG_MAX_FILE_BYTES) {
      setFileError(t("systemConfig.import.fileTooLarge", { limit: formatBytes(CONFIG_MAX_FILE_BYTES) }));
      return;
    }

    const reader = new FileReader();
    readerRef.current = reader;
    reader.onload = () => {
      if (readerRef.current !== reader) return;
      readerRef.current = null;
      try {
        const json = JSON.parse(reader.result as string);
        if (json.schemaVersion !== EXPORT_SCHEMA_VERSION) {
          setFileError(t("systemConfig.import.schemaVersionMismatch", { fileVersion: json.schemaVersion ?? "?", currentVersion: EXPORT_SCHEMA_VERSION }));
          // Drop any previously selected valid payload so Preview/Execute
          // cannot run against the old file under the new (invalid) filename.
          setSelectedFile(null);
          return;
        }
        setSelectedFile(json as ExportFile);
      } catch {
        // File content is not valid JSON or schema mismatch — show an error to the user.
        setFileError(t("systemConfig.import.invalidFile"));
        setSelectedFile(null);
      }
    };
    reader.onerror = () => {
      if (readerRef.current !== reader) return;
      readerRef.current = null;
      setFileError(t("systemConfig.import.invalidFile"));
    };
    reader.readAsText(file);
  }

  // ── Import preview ───────────────────────────────────────

  async function handlePreview() {
    if (!selectedFile || previewRequest.current || executingRef.current) return;
    const controller = new AbortController();
    previewRequest.current = controller;
    setPreviewing(true);
    setPreview(null);
    setImportError(null);
    try {
      // csrfFetch returns parsed JSON (throws on !ok) — do not treat as Response.
      const data = await csrfFetch<{ preview?: ImportPreview; error?: string }>("/api/system/import", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file: selectedFile,
          dryRun: true,
          overwriteExisting: overwrite,
          importUsers,
          importSettings,
        }),
      });
      if (previewRequest.current !== controller) return;
      if (!data.preview) throw new Error(data.error || "IMPORT_PREVIEW_FAILED");
      setPreview(data.preview);
      setBackupState("idle");
    } catch (err) {
      if (previewRequest.current !== controller) return;
      setImportError(describeImportFailure(err, "systemConfig.import.error.previewFailed"));
    } finally {
      if (previewRequest.current === controller) {
        previewRequest.current = null;
        setPreviewing(false);
      }
    }
  }

  // ── Execute import ───────────────────────────────────────

  async function handleExecute() {
    if (!selectedFile || !preview || executingRef.current) return;
    executingRef.current = true;
    setExecuting(true);
    setResult(null);
    setImportError(null);
    try {
      const data = await csrfFetch<{
        result?: { created: number; updated: number; skipped: number };
        error?: string;
      }>("/api/system/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file: selectedFile,
          dryRun: false,
          overwriteExisting: overwrite,
          importUsers,
          importSettings,
        }),
      });
      if (data.result) {
        setResult(data.result);
        // Only a finished import retires its preview. A failed one keeps it: what was about to be written is
        // exactly what the administrator needs next to the reason it was refused.
        setPreview(null);
        if (importSettings) onSettingsImported?.();
      } else {
        setImportError(describeImportFailure(new Error(data.error || "IMPORT_FAILED"), "systemConfig.import.result.error"));
      }
    } catch (err) {
      setImportError(describeImportFailure(err, "systemConfig.import.result.error"));
    } finally {
      executingRef.current = false;
      setExecuting(false);
      setConfirmingImport(false);
    }
  }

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
                {t(`systemConfig.import.preview.table.${issue.table}`)} · {issue.id} · {t(issue.reason, { key: issue.id })}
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
