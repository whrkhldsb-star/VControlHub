"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { readTemplateCommand } from "@/lib/command/template-command";
import { cn } from "@/lib/ui/cn";

const BLOCK = "overflow-auto whitespace-pre-wrap break-all font-mono text-xs";

/**
 * A command's text for whoever reviews it. One made from a template is sent in a wrapper that keeps its values data
 * (`sh -c …`, an encoded launcher on Windows): shown is what a person would have typed, and the exact text sent
 * stays one click away.
 */
export function CommandText({ command, label, className }: { command: string; label?: string; className?: string }) {
  const { t } = useI18n();
  const typed = readTemplateCommand(command);
  return (
    <div className={className}>
      <pre tabIndex={0} aria-label={label} data-inset className={cn(BLOCK, "max-h-40 px-3 py-2 text-[var(--text-primary)]")}>{typed ?? command}</pre>
      {typed === null ? null : (
        <details className="mt-1.5 text-xs text-[var(--text-muted)]">
          <summary className="w-fit cursor-pointer">{t("common.commandAsSent")}</summary>
          <pre className={cn(BLOCK, "mt-1.5 max-h-40 px-3")}>{command}</pre>
        </details>
      )}
    </div>
  );
}
