import type { ReactNode } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { CommandText } from "@/components/command-text";
import { riskReasonKey } from "@/lib/command/risk-level";
import { ApiError } from "@/lib/http/api-client-error";
import { knownLabel } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";

/** What is asked about a command that runs with nobody approving it: what happens, why it is severe, where, and its text. */
export function SevereCommand({ lead, riskReasons, where, command }: { lead: ReactNode; riskReasons: readonly string[]; where: ReactNode; command: string | null }) {
  const { t } = useI18n();
  const reason = riskReasons[0];
  const label = reason ? knownLabel(t, riskReasonKey(reason)) : null;
  return (
    <div className="space-y-2">
      <p>{lead}</p>
      {label === null ? null : <p data-risk-reason={reason}>{label}</p>}
      {where}
      {command ? <CommandText command={command} /> : null}
    </div>
  );
}

export type SevereSchedule = { riskLevel: string; riskReasons: string[]; command: string; serverNames: string[]; save: () => Promise<void> };

/** The risk of a save that the server refused until somebody confirms it; null for any other failure. */
export function severeRefusal(error: unknown): Pick<SevereSchedule, "riskLevel" | "riskReasons"> | null {
  const details = error instanceof ApiError ? error.body.details as { requiresConfirmation?: unknown; riskLevel?: unknown; riskReasons?: unknown } | undefined : undefined;
  if (details?.requiresConfirmation !== true || typeof details.riskLevel !== "string") return null;
  return { riskLevel: details.riskLevel, riskReasons: Array.isArray(details.riskReasons) ? details.riskReasons.map(String) : [] };
}

/** Asks once before a severe command is left to run on its own; later runs do not ask. */
export function SevereScheduleDialog({ name, severe, onClose }: { name: string; severe: SevereSchedule | null; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      open={severe !== null}
      title={t("scheduledTasks.severe.title", { name })}
      description={severe ? (
        <SevereCommand
          lead={t(severe.riskLevel === "critical" ? "scheduledTasks.severe.critical" : "scheduledTasks.severe.high", { count: severe.serverNames.length, option: t("scheduledTasks.approval.everyRun") })}
          riskReasons={severe.riskReasons}
          where={<p className="text-xs text-[var(--text-secondary)]">{severe.serverNames.join(t("common.listSeparator"))}</p>}
          command={severe.command}
        />
      ) : undefined}
      cancelLabel={t("scheduledTasksPage.cancel")}
      confirmLabel={t("scheduledTasks.severe.confirm")}
      onCancel={onClose}
      onConfirm={() => severe?.save()}
      errorFallback={t("scheduledTasks.updateFailed")}
      closeOnBackdrop={false}
    />
  );
}
