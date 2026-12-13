"use client";

import { useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { apiRequest } from "@/lib/http/api-client";
import { getErrorMessage, readRefusal } from "@/lib/http/error-message";
import { useAsyncAction } from "@/lib/hooks/use-async-action";

/** A full export waiting for the password that releases it: where it goes and under which file name. */
type PendingFullExport = { scope: "team" | "global"; prefix: string; purpose: "export" | "backup" };

/**
 * The configuration export: standard or full (the current password again), for one customer or the whole platform,
 * and the one-click backup of everything taken before an import.
 */
export function useConfigExport() {
  const { t } = useI18n();
  const plainExport = useAsyncAction();
  const exporting = plainExport.busyKey !== null;
  const exportError = plainExport.error;
  const [backupState, setBackupState] = useState<"idle" | "exporting" | "done">("idle");
  const [backupError, setBackupError] = useState<string | null>(null);
  const [exportMode, setExportMode] = useState<"standard" | "full">("standard");
  const [exportScope, setExportScope] = useState<"team" | "global">("team");
  // A full export takes the current password again (the API refuses it without): asked for in a dialog.
  const [pendingFullExport, setPendingFullExport] = useState<PendingFullExport | null>(null);
  const [stepUpPassword, setStepUpPassword] = useState("");
  const [stepUpBusy, setStepUpBusy] = useState(false);
  const [stepUpError, setStepUpError] = useState<string | null>(null);

  // ── Export ──────────────────────────────────────────────

  async function downloadExport(mode: "standard" | "full", scope: "team" | "global", prefix: string, currentPassword?: string) {
    // A raw response keeps the download body intact. A full export is a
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
    const res = await apiRequest<Response>(request.url, { ...request.init, raw: true });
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
    await plainExport.run("export", () => downloadExport(exportMode, exportScope, "vch-config"), { fallback: t("systemConfig.export.error") });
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

  return {
    exporting, exportError, backupState, setBackupState, backupError, setBackupError,
    exportMode, setExportMode, exportScope, setExportScope,
    pendingFullExport, setPendingFullExport, stepUpPassword, setStepUpPassword, stepUpBusy, stepUpError, setStepUpError,
    handleBackupExport, handleExport, confirmFullExport,
  };
}
