"use client";

import { useId } from "react";

import { X } from "@/components/icons";
import { Chip } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import type { AlertRule, ServerOption } from "./alert-rule-types";

export type RuleTargets = Pick<AlertRule, "serverIds" | "excludedServerIds">;

/** Which servers a rule watches: every one of them, every one without those left out, or the ones picked by name. */
export function RuleTargetsField({ servers, value, onChange }: {
  servers: ServerOption[];
  value: RuleTargets;
  onChange: (value: RuleTargets) => void;
}) {
  const { t } = useI18n();
  const labelId = useId();
  const { serverIds, excludedServerIds } = value;
  const leftOut = servers.filter((server) => excludedServerIds.includes(server.id));
  const toggle = (id: string) => onChange({ ...value, serverIds: serverIds.includes(id) ? serverIds.filter((other) => other !== id) : [...serverIds, id] });

  return (
    <div role="group" aria-labelledby={labelId} className="min-w-0 space-y-1.5">
      <span id={labelId} className="ui-label block">{t("alertRulesPage.createForm.targetNodes")}</span>
      <div data-tile className="flex flex-wrap gap-1.5 p-2">
        {servers.length === 0 ? (
          <span className="text-xs text-[var(--text-muted)]">{t("alertRulesPage.createForm.noNodes")}</span>
        ) : (
          <>
            <Chip selected={serverIds.length === 0} onClick={() => onChange({ ...value, serverIds: [] })}>
              {t("alertRulesPage.createForm.allNodes")}
            </Chip>
            {servers.map((server) => (
              <Chip key={server.id} selected={serverIds.includes(server.id)} onClick={() => toggle(server.id)}>{server.name}</Chip>
            ))}
          </>
        )}
      </div>
      {/* Only a rule for every server leaves some out: one that names its servers simply does not name them. */}
      {serverIds.length === 0 && servers.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[var(--text-muted)]">{t("alertRulesPage.createForm.leftOut")}</span>
          {leftOut.map((server) => (
            <Chip
              key={server.id}
              tone="warning"
              selected
              icon={<X size={12} aria-hidden />}
              aria-label={t("alertRulesPage.createForm.watchAgain", { name: server.name })}
              title={t("alertRulesPage.createForm.watchAgain", { name: server.name })}
              onClick={() => onChange({ ...value, excludedServerIds: excludedServerIds.filter((id) => id !== server.id) })}
            >
              {server.name}
            </Chip>
          ))}
          {leftOut.length < servers.length ? (
            <select
              value=""
              aria-label={t("alertRulesPage.createForm.leaveOut")}
              onChange={(e) => onChange({ ...value, excludedServerIds: [...excludedServerIds, e.target.value] })}
              className={cn(UI_INPUT, "w-auto max-w-full")}
            >
              <option value="">{t("alertRulesPage.createForm.leaveOut")}</option>
              {servers.filter((server) => !leftOut.includes(server)).map((server) => <option key={server.id} value={server.id}>{server.name}</option>)}
            </select>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
