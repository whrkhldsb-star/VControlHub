"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import type { DiffRow } from "./text-preview-types";

/** The changed lines of a text, "-" as they were and "+" as they would be; the first 80 of them. */
export function DiffRowsList({ rows }: { rows: DiffRow[] }) {
  const { t } = useI18n();
  return (
    <div data-inset="" className="mt-3 max-h-72 overflow-auto">
      {rows.length === 0 ? (
        <p className="px-3 py-2 text-xs text-[var(--text-secondary)]">{t("textPreview.diffEmpty")}</p>
      ) : (
        <ul className="divide-y divide-[var(--border-subtle)]">
          {rows.slice(0, 80).map((row) => (
            <li key={`${row.line}-${row.kind}`} className="grid grid-cols-1 gap-1 px-3 py-2 text-xs md:grid-cols-[80px_minmax(0,1fr)_minmax(0,1fr)]">
              <span className="font-mono text-[var(--text-muted)]">L{row.line} · {row.kind === "added" ? t("textPreview.diffKind.added") : row.kind === "removed" ? t("textPreview.diffKind.removed") : t("textPreview.diffKind.changed")}</span>
              <code className="min-h-5 whitespace-pre-wrap break-all rounded-lg bg-[var(--danger-bg)]/20 px-2 py-1 text-[var(--danger)]">- {row.before}</code>
              <code className="min-h-5 whitespace-pre-wrap break-all rounded-lg bg-[var(--success-bg)] px-2 py-1 text-[var(--success)]">+ {row.after}</code>
            </li>
          ))}
          {rows.length > 80 ? <li className="px-3 py-2 text-xs text-[var(--text-muted)]">{t("textPreview.diffMore", { count: rows.length - 80 })}</li> : null}
        </ul>
      )}
    </div>
  );
}
