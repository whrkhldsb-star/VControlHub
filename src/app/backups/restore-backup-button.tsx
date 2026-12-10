"use client";

import { useEffect, useRef, useState } from "react";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Check, Copy, Download } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { Notice, SegmentedControl } from "@/components/ui-primitives";
import { UI_LABEL } from "@/lib/ui/classes";
import { copyText } from "@/lib/ui/clipboard";
import { getBackupTypeLabel } from "@/lib/i18n/domain-labels";
import { formatDateTime } from "@/lib/datetime/format";

type Props = {
  backupId: string;
  backupType: string;
  disabled?: boolean;
};

const COPY_ALL_KEY = "all";

/** The steps as one text to paste into a terminal or a note: numbered comment, then the command. */
export function buildRestoreRunbook(steps: ReadonlyArray<{ label: string; command: string }>): string {
  return steps.map((step, index) => `# ${index + 1}. ${step.label}\n${step.command}`).join("\n\n") + "\n";
}

/** The file "Download steps" saves (S4-10): a heading line saying what it is for, then the runbook. */
export function restoreRunbookFile(header: string, steps: ReadonlyArray<{ label: string; command: string }>, backupId: string) {
  const name = `restore-${backupId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "backup"}.txt`;
  return { name, text: `# ${header}\n\n${buildRestoreRunbook(steps)}` };
}

type OfflineRestorePlan = {
  checksumSha256: string;
  component: "database" | "files" | "all";
  commands: {
    stopServices: string | null;
    safetySnapshot: string;
    restore: string;
    startServices: string | null;
  };
};

/**
 * Restore is offline only: the platform cannot safely replace its own database
 * and files while it serves requests. This dialog verifies the backup on the
 * server and shows the exact commands to run with the services stopped; the
 * restore scripts refuse to run while the platform is online.
 */
export function RestoreBackupButton({ backupId, backupType, disabled = false }: Props) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [component, setComponent] = useState<"all" | "database" | "files">("all");
  const [plan, setPlan] = useState<OfflineRestorePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);

  const copyCommand = async (key: string, command: string) => {
    if (!(await copyText(command))) return;
    setCopiedKey(key);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedKey(null);
    }, 2000);
  };

  const openDialog = () => {
    setPlan(null);
    setError(null);
    setOpen(true);
  };

  // A plan answers the component it was asked for. Switching component while
  // one is being prepared made the late answer show "all" steps under a
  // "files" selection; only the latest request may set the plan.
  const latestRequest = useRef(0);
  const prepare = async () => {
    const request = ++latestRequest.current;
    setPending(true);
    setPlan(null);
    setError(null);
    try {
      const result = await csrfFetch(`/api/backups/${backupId}/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ component }),
      }) as { offlineRestore?: OfflineRestorePlan };
      if (request !== latestRequest.current) return;
      if (!result.offlineRestore) throw new Error(t("backupsPage.restore.errorFallback"));
      setPlan(result.offlineRestore);
    } catch (prepareError) {
      if (request !== latestRequest.current) return;
      setError(getErrorMessage(prepareError, t("backupsPage.restore.errorFallback")));
    } finally {
      if (request === latestRequest.current) setPending(false);
    }
  };

  const copyAll = async () => {
    if (!(await copyText(buildRestoreRunbook(steps)))) return;
    setCopiedKey(COPY_ALL_KEY);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedKey(null);
    }, 2000);
  };

  /** Save the steps as a text file, to keep them once this page is gone with the stopped services. */
  const downloadSteps = () => {
    const file = restoreRunbookFile(
      t("backupsPage.restore.downloadHeader", { id: backupId, type: getBackupTypeLabel(t, backupType), time: formatDateTime(new Date(), locale) }),
      steps,
      backupId,
    );
    const url = URL.createObjectURL(new Blob([file.text], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.name;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const steps = plan
    ? [
        { key: "stop", label: t("backupsPage.restore.step.stop"), command: plan.commands.stopServices ?? t("backupsPage.restore.step.stopManual") },
        { key: "snapshot", label: t("backupsPage.restore.step.snapshot"), command: plan.commands.safetySnapshot },
        { key: "restore", label: t("backupsPage.restore.step.restore"), command: plan.commands.restore },
        { key: "start", label: t("backupsPage.restore.step.start"), command: plan.commands.startServices ?? t("backupsPage.restore.step.startManual") },
      ]
    : [];

  return (
    <div className="grid gap-1">
      <ActionButton size="sm" variant="danger" disabled={disabled} onClick={openDialog} className="w-fit">
        {t("common.restore")}
      </ActionButton>
      {open && (
        <Dialog
          open
          size="lg"
          placement="sheet"
          onClose={() => setOpen(false)}
          closeOnBackdrop={false}
          busy={pending}
          title={t("backupsPage.restore.offlineTitle")}
          description={t("backupsPage.restore.offlineIntro", { type: getBackupTypeLabel(t, backupType) })}
          footer={plan ? (
            <ActionButton variant="primary" onClick={() => setOpen(false)}>
              {t("common.close")}
            </ActionButton>
          ) : (
            <>
              <ActionButton variant="secondary" disabled={pending} onClick={() => setOpen(false)}>
                {t("common.cancel")}
              </ActionButton>
              <ActionButton variant="primary" loading={pending} onClick={prepare}>
                {pending ? t("backupsPage.restore.preparing") : t("backupsPage.restore.prepare")}
              </ActionButton>
            </>
          )}
        >
          <div className="space-y-4">
            {backupType === "FULL" ? (
              <div className="grid gap-1.5">
                <span className={UI_LABEL}>{t("backupsPage.restore.component.label")}</span>
                <SegmentedControl
                  ariaLabel={t("backupsPage.restore.component.label")}
                  value={component}
                  onChange={(next) => {
                    latestRequest.current += 1;
                    setPending(false);
                    setComponent(next);
                    setPlan(null);
                  }}
                  options={(["all", "database", "files"] as const).map((c) => ({ value: c, label: t(`backupsPage.restore.component.${c}`), tone: "danger" as const }))}
                />
              </div>
            ) : null}
            {error ? <Notice tone="danger" compact>{error}</Notice> : null}
            {plan ? (
              <div className="space-y-3">
                <Notice tone="success" compact>
                  {t("backupsPage.restore.verified", { checksum: plan.checksumSha256.slice(0, 12) })}
                </Notice>
                {/* The first step stops this app, and this page with it: the whole runbook goes somewhere that stays open. */}
                <Notice tone="warning" title={t("backupsPage.restore.stopWarningTitle")} data-testid="restore-stop-warning">
                  <p>{t("backupsPage.restore.stopWarning")}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <ActionButton
                      size="sm"
                      variant="secondary"
                      icon={copiedKey === COPY_ALL_KEY ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                      onClick={() => void copyAll()}
                    >
                      {copiedKey === COPY_ALL_KEY ? t("backupsPage.restore.copiedAll") : t("backupsPage.restore.copyAll")}
                    </ActionButton>
                    <ActionButton size="sm" variant="secondary" icon={<Download size={14} aria-hidden />} onClick={downloadSteps}>
                      {t("backupsPage.restore.download")}
                    </ActionButton>
                  </div>
                </Notice>
                <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.restore.copyAllHint")}</p>
                <ol className="space-y-3">
                  {steps.map((step) => (
                    <li key={step.key} className="grid gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--text-primary)]">{step.label}</span>
                        <ActionButton
                          size="xs"
                          variant="ghost"
                          icon={copiedKey === step.key ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                          onClick={() => void copyCommand(step.key, step.command)}
                        >
                          {copiedKey === step.key ? t("backupsPage.restore.copied") : t("backupsPage.restore.copy")}
                        </ActionButton>
                      </div>
                      <code data-inset="" className="block overflow-x-auto whitespace-pre p-2 font-mono text-xs text-[var(--text-secondary)]">
                        {step.command}
                      </code>
                    </li>
                  ))}
                </ol>
                <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.restore.offlineNote")}</p>
              </div>
            ) : null}
          </div>
        </Dialog>
      )}
    </div>
  );
}
