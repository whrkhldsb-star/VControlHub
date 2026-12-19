"use client";

import { useEffect, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { api } from "@/lib/http/api-client";
import { CONFIG_MAX_FILE_BYTES, EXPORT_SCHEMA_VERSION } from "@/lib/system/config-format";
import type { ExportFile, ImportPreview } from "@/lib/system/config-schema";
import { getErrorMessage } from "@/lib/http/error-message";
import { formatBytes } from "@/lib/format/bytes";
import { ApiError } from "@/lib/http/api-client-error";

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

/** Reading a configuration file, previewing what importing it would change, and importing it. */
export function useConfigImport({ onSettingsImported, onPreviewed }: {
  onSettingsImported?: () => void;
  /** A preview arrived: whatever backup was taken before it now belongs to an earlier preview. */
  onPreviewed: () => void;
}) {
  const { t } = useI18n();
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
      const data = await api.post<{ preview?: ImportPreview; error?: string }>("/api/system/import", {
        file: selectedFile,
        dryRun: true,
        overwriteExisting: overwrite,
        importUsers,
        importSettings,
      }, { signal: controller.signal });
      if (previewRequest.current !== controller) return;
      if (!data.preview) throw new Error(data.error || "IMPORT_PREVIEW_FAILED");
      setPreview(data.preview);
      onPreviewed();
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
      const data = await api.post<{
        result?: { created: number; updated: number; skipped: number; settingsWritten?: number };
        error?: string;
      }>("/api/system/import", {
        file: selectedFile,
        dryRun: false,
        overwriteExisting: overwrite,
        importUsers,
        importSettings,
      });
      if (data.result) {
        setResult(data.result);
        // Only a finished import retires its preview. A failed one keeps it: what was about to be written is
        // exactly what the administrator needs next to the reason it was refused.
        setPreview(null);
        if (importSettings && data.result.settingsWritten !== 0) onSettingsImported?.();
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

  return {
    selectedFile, selectedFileName, fileError,
    overwrite, setOverwrite, importUsers, setImportUsers, importSettings, setImportSettings,
    previewing, preview, executing, result, importError, confirmingImport, setConfirmingImport,
    invalidatePreview, stageLabel, handleFileSelect, handlePreview, handleExecute,
  };
}
