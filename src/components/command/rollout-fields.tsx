"use client";

import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";

/** How a command reaches several servers: one first, so many at a time, stopping at the first failure. */
export type Rollout = { canaryFirst: boolean; maxConcurrency: number; stopOnFailure: boolean };

export const DEFAULT_ROLLOUT: Rollout = { canaryFirst: false, maxConcurrency: 5, stopOnFailure: false };

export function RolloutFields({ targets, canaryId, onCanary, value, onChange, canaryMissing = false }: {
  targets: ReadonlyArray<{ id: string; name: string; host: string }>;
  canaryId: string;
  onCanary: (id: string) => void;
  value: Rollout;
  onChange: (next: Rollout) => void;
  /** The server that was to go first is no longer among the targets: another has to be named. */
  canaryMissing?: boolean;
}) {
  const { t } = useI18n();
  return <>
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={value.canaryFirst} onChange={(event) => onChange({ ...value, canaryFirst: event.target.checked })} className="accent-[var(--color-action)]" />
      {t("commandsPage.canaryFirst")}
    </label>
    {canaryMissing ? <Notice tone="warning">{t("commandsPage.replaceCanary")}</Notice> : null}
    {value.canaryFirst ? (
      <label className="ui-label grid gap-1.5">
        {t("commandsPage.canaryTarget")}
        <select className={UI_INPUT} value={canaryMissing ? "" : canaryId} onChange={(event) => onCanary(event.target.value)}>
          <option disabled value="">{t("commandsPage.chooseCanary")}</option>
          {targets.map((target) => <option key={target.id} value={target.id}>{target.name} ({target.host})</option>)}
        </select>
      </label>
    ) : null}
    <label className="ui-label grid gap-1.5">
      {t("commandsPage.concurrency")}
      <select className={UI_INPUT} value={value.maxConcurrency} onChange={(event) => onChange({ ...value, maxConcurrency: Number(event.target.value) })}>
        {[1, 2, 3, 4, 5].map((count) => <option key={count}>{count}</option>)}
      </select>
    </label>
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={value.stopOnFailure} onChange={(event) => onChange({ ...value, stopOnFailure: event.target.checked })} className="accent-[var(--color-action)]" />
      {t("commandsPage.stopOnFailure")}
    </label>
  </>;
}
