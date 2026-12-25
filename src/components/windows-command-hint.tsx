"use client";

import { ActionButton } from "@/components/action-button";
import { POWERSHELL_FIRST_LINE, powerShellScript } from "@/lib/command/powershell-script";
import { useI18n } from "@/lib/i18n/use-locale";
import type { SnippetTargetOs } from "@/lib/snippet/schema";

/** Below the editor of a command for Windows servers: what they make of its text, and the way to a PowerShell script. */
export function WindowsCommandHint({ os, value, onChange }: { os: SnippetTargetOs | undefined; value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  if (os !== "WINDOWS") return null;
  if (powerShellScript(value) !== null) return <p className="text-xs text-[var(--text-muted)]">{t("commandsPage.powershell.on")}</p>;
  return (
    <p className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
      {t("commandsPage.powershell.off")}
      <ActionButton variant="secondary" size="sm" onClick={() => onChange(`${POWERSHELL_FIRST_LINE}\n${value}`)}>{t("commandsPage.powershell.use")}</ActionButton>
    </p>
  );
}
