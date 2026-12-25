import { backupFailureSentence } from "@/lib/backup/failure-sentence";
import type { TFn } from "@/lib/i18n/translations";

/** A failed backup's reason in one sentence; what the tool printed, and its command line, is folded under it. */
export function BackupFailure({ message, t }: { message: string; t: TFn }) {
  const sentence = backupFailureSentence(message) ?? message;
  return (
    <div className="mt-2 text-xs [overflow-wrap:anywhere]">
      <p className="text-[var(--danger)]">{t("backupsPage.records.error", { message: sentence })}</p>
      {message.trim() !== sentence && (
        <details className="mt-1 text-[var(--text-muted)]">
          <summary className="cursor-pointer">{t("backupsPage.records.errorOutput")}</summary>
          <pre data-inset="" className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap p-2 font-mono">{message}</pre>
        </details>
      )}
    </div>
  );
}
