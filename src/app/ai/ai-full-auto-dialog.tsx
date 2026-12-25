"use client";

/**
 * Explicit confirmation before a conversation enters Full auto (or renews it): what it allows, what it never allows,
 * how much one turn may do, which servers it reaches, and for how long — from half an hour to seven days, capped by
 * the platform's maximum.
 */
import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { AlertTriangle } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { Chip, Notice } from "@/components/ui-primitives";
import { MAX_MUTATING_STEPS_PER_TURN, maxToolRoundsForMode } from "@/lib/ai/execution-mode-limits";
import { useI18n } from "@/lib/i18n/use-locale";

import { defaultFullAutoTtl, formatTtlDuration, fullAutoTtlOptions } from "./ai-automation-mode";
import { maxConsecutiveAutoContinues } from "./hooks/use-ai-continuation";

export function AiFullAutoDialog({
  open,
  busy,
  maxTtlMinutes,
  defaultTtlMinutes,
  allowCritical,
  pinnedServerNames,
  renewing = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  maxTtlMinutes: number;
  defaultTtlMinutes: number;
  allowCritical: boolean;
  pinnedServerNames: string[];
  /** Full auto is already on: confirming starts the window again from now. */
  renewing?: boolean;
  onCancel: () => void;
  onConfirm: (ttlMinutes: number) => void;
}) {
  const { t } = useI18n();
  const options = fullAutoTtlOptions(maxTtlMinutes);
  const [chosenTtl, setTtl] = useState<number | null>(null);
  // A refreshed platform ceiling can invalidate a selection while the dialog is open.
  const ttl = chosenTtl !== null && options.includes(chosenTtl) ? chosenTtl
    : defaultFullAutoTtl({ maxFullAutoTtlMinutes: maxTtlMinutes, defaultFullAutoTtlMinutes: defaultTtlMinutes });
  const duration = (minutes: number) => formatTtlDuration(minutes, t);

  return (
    <Dialog
      open={open}
      onClose={onCancel}
      busy={busy}
      role="alertdialog"
      closeOnBackdrop={false}
      icon={<AlertTriangle size={18} aria-hidden className="text-[var(--danger)]" />}
      title={t("aiPage.fullAuto.title")}
      description={t("aiPage.fullAuto.desc")}
      panelProps={{ "data-full-auto-dialog": "" }}
      footer={
        <>
          <ActionButton variant="secondary" disabled={busy} onClick={onCancel}>
            {t("aiPage.cancel")}
          </ActionButton>
          <ActionButton variant="danger-solid" loading={busy} onClick={() => onConfirm(ttl)}>
            {t("aiPage.fullAuto.confirm", { duration: duration(ttl) })}
          </ActionButton>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <Notice tone="warning">{t("aiPage.fullAuto.warning")}</Notice>
        <ul className="list-disc space-y-1 pl-5 text-xs text-[var(--text-secondary)]">
          <li>{t(allowCritical ? "aiPage.fullAuto.criticalAllowedNote" : "aiPage.fullAuto.criticalNote")}</li>
          <li>{t("aiPage.fullAuto.secretNote")}</li>
          <li>
            {t("aiPage.fullAuto.budgetNote", {
              steps: MAX_MUTATING_STEPS_PER_TURN,
              rounds: maxToolRoundsForMode("FULL_AUTO"),
              continues: maxConsecutiveAutoContinues("FULL_AUTO"),
            })}
          </li>
          <li className="[overflow-wrap:anywhere]">
            {pinnedServerNames.length > 0
              ? t("aiPage.fullAuto.pinsNote", { servers: pinnedServerNames.join(t("common.listSeparator")) })
              : t("aiPage.fullAuto.noPinsNote")}
          </li>
        </ul>
        <div>
          <p className="ui-label mb-1.5">{t("aiPage.fullAuto.ttlLabel")}</p>
          {/* Six windows wrap onto a second row on a phone instead of scrolling out of sight. */}
          <div role="group" aria-label={t("aiPage.fullAuto.ttlLabel")} data-full-auto-ttl="" className="flex flex-wrap gap-1.5">
            {options.map((minutes) => (
              <Chip
                key={minutes}
                selected={ttl === minutes}
                tone="danger"
                disabled={busy}
                data-ttl-minutes={minutes}
                onClick={() => setTtl(minutes)}
              >
                {duration(minutes)}
              </Chip>
            ))}
          </div>
          {renewing ? <p className="mt-1.5 text-xs text-[var(--text-muted)]">{t("aiPage.fullAuto.restartsNote")}</p> : null}
        </div>
      </div>
    </Dialog>
  );
}
