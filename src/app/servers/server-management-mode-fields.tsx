"use client";

import { useState } from "react";
import { Radio, Server } from "@/components/icons";
import { useI18n } from "@/lib/i18n/use-locale";

export function ServerManagementModeFields({
  selectedValue,
  onChange,
  platform = "LINUX",
}: {
  selectedValue?: "DIRECT" | "AGENT";
  onChange?: (value: "DIRECT" | "AGENT") => void;
  /** Windows nodes have different channel semantics (no SSH fallback). */
  platform?: "LINUX" | "WINDOWS";
}) {
  const { t } = useI18n();
  const [localValue, setValue] = useState<"DIRECT" | "AGENT">("DIRECT");
  const value = selectedValue ?? localValue;
  const options = [
    {
      value: "DIRECT" as const,
      Icon: Server,
      title: t(platform === "WINDOWS" ? "serversPage.management.directWindows" : "serversPage.management.direct"),
      detail: t(platform === "WINDOWS" ? "serversPage.management.directHintWindows" : "serversPage.management.directHint"),
    },
    {
      value: "AGENT" as const,
      Icon: Radio,
      title: t("serversPage.management.agent"),
      detail: t(platform === "WINDOWS" ? "serversPage.management.agentHintWindows" : "serversPage.management.agentHint"),
    },
  ];
  return (
    <fieldset className="space-y-2">
      <legend className="ui-label">{t("serversPage.management.title")}</legend>
      <input type="hidden" name="managementMode" value={value} />
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => {
          const selected = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              data-tile=""
              aria-pressed={selected}
              onClick={() => {
                if (selectedValue === undefined) setValue(option.value);
                onChange?.(option.value);
              }}
              className="min-h-[76px] p-3 text-left transition"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]"><option.Icon size={16} className="shrink-0 text-[var(--accent)]" aria-hidden="true" />{option.title}</span>
              <span className="mt-1 block text-xs leading-5 text-[var(--text-muted)]">{option.detail}</span>
            </button>
          );
        })}
      </div>
      {platform === "LINUX" && value === "AGENT" && (
        <p className="text-xs leading-5 text-[var(--text-secondary)]">{t("serversPage.agent.requirements")}</p>
      )}
    </fieldset>
  );
}
