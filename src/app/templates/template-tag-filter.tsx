"use client";

import { useState } from "react";

import { Chip } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

/** The tags most templates carry; the rest wait behind "more". Forty of them took nine lines above the list. */
const SHOWN = 6;

export function TemplateTagFilter({ templates, selected, onSelect }: {
  templates: ReadonlyArray<{ tags: string[] }>;
  selected: string | null;
  onSelect: (tag: string | null) => void;
}) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const counts = new Map<string, number>();
  for (const tag of templates.flatMap((template) => template.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  const ranked = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b));
  if (!ranked.length) return null;
  const first = ranked.slice(0, SHOWN);
  // A chosen tag stays in sight wherever it ranks.
  const shown = all ? ranked : selected && !first.includes(selected) ? [...first, selected] : first;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-[var(--text-muted)]">{t("templatesPage.filter.label")}</span>
      <Chip selected={!selected} onClick={() => onSelect(null)}>{t("templatesPage.filter.all")}</Chip>
      {shown.map((tag) => <Chip key={tag} selected={selected === tag} onClick={() => onSelect(selected === tag ? null : tag)}>#{tag}</Chip>)}
      {ranked.length > SHOWN ? (
        <Chip aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t("templatesPage.filter.fewer") : t("templatesPage.filter.more", { count: ranked.length - shown.length })}
        </Chip>
      ) : null}
    </div>
  );
}
