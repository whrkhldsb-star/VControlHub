"use client";

/**
 * Pending-change tooling for the settings page (split from
 * settings-client.tsx).
 *
 * Public surface:
 *   - `PendingChange` type
 *   - `getPendingChanges` — diff helper used by both the inline diff
 *     badge and the high-risk confirm modal.
 *   - `renderDiffValue` — shared value truncator/escape for diff cells.
 *   - `SaveButtonWithDiff` — the "Save" CTA + collapsible diff table.
 *   - `HighRiskConfirmModal` — `<dialog>` second-confirm before
 *     persisting any `high` risk change.
 */
import { useState, type ReactNode } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { hiddenPageNames } from "@/lib/settings/navigation";
import type { FieldType, SectionDef, SelectOption } from "./field-schema";
import { FieldRiskBadge } from "./settings-field-risk";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";

import { IconChevronDown } from "@/components/nav-icons";
import { Dialog } from "@/components/ui/dialog";
import { AlertTriangle } from "@/components/icons";
export type PendingChange = {
  key: string;
  labelKey: string;
  oldValue: string;
  newValue: string;
  riskLevel: "low" | "medium" | "high";
  sectionId: string;
  fieldType: FieldType;
  /** A select's choices: the diff names a value by its label ("High-risk commands only"), not "high_risk". */
  options?: SelectOption[];
};

/** Diff current settings against the initial snapshot, returning only
 * fields whose value changed, in section order. */
export function getPendingChanges(
  sections: SectionDef[],
  settings: Record<string, string>,
  initialSettings: Record<string, string>,
): PendingChange[] {
  const out: PendingChange[] = [];
  for (const section of sections) {
    for (const field of section.fields) {
      const newValue = settings[field.key] ?? "";
      const oldValue = initialSettings[field.key] ?? "";
      if (newValue === oldValue) continue;
      out.push({
        key: field.key,
        labelKey: field.labelKey,
        oldValue,
        newValue,
        riskLevel: field.riskLevel ?? "low",
        sectionId: section.id,
        fieldType: field.type,
        ...(field.options ? { options: field.options } : {}),
      });
    }
  }
  return out;
}

/** Truncate + display-safe a value for the diff table. Empty strings
 * display as the localized "（空）" sentinel so it's never blank.
 * Password fields are redacted so secrets never paint into the DOM. */
export function renderDiffValue(
  value: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
  max = 60,
  fieldType?: FieldType,
  options?: SelectOption[],
): string {
  if (fieldType === "password") return value === "" ? t("settingsClient.emptyValue") : t("settingsClient.maskedSecret");
  if (fieldType === "navigation") return hiddenPageNames(value, t);
  // A switch and a select are said in the page's words: "true", "high_risk" and "full_auto" are stored values.
  if (fieldType === "switch") {
    if (value === "true") return t("settingsClient.diffValue.on");
    if (value === "false") return t("settingsClient.diffValue.off");
    if (value === "") return t("settingsClient.diffValue.default");
  }
  if (fieldType === "select") {
    const option = options?.find((candidate) => candidate.value === value);
    if (option) return t(option.labelKey);
  }
  if (value === "") return t("settingsClient.emptyValue");
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

/**
 * The footer of a settings card: what `leading` says at the left (the last change), and at the right the pending
 * changes, tinted by their highest risk, which open an inline diff table (field / before / after / risk), and Save,
 * which turns to the danger colour when a high-risk change is queued.
 */
export function SaveButtonWithDiff({
  leading,
  pendingChanges,
  expanded,
  onToggleExpand,
  saving,
  disabled = false,
  error,
  onClick,
}: {
  leading?: ReactNode;
  pendingChanges: PendingChange[];
  expanded: boolean;
  onToggleExpand: () => void;
  saving: boolean;
  /** Another section is being saved. */
  disabled?: boolean;
  /** Why the last save of this section was refused. */
  error?: string | null;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const count = pendingChanges.length;
  const highCount = pendingChanges.filter((c) => c.riskLevel === "high").length;
  const mediumCount = pendingChanges.filter((c) => c.riskLevel === "medium").length;
  return (
    <div className="w-full space-y-2" data-component="save-button-with-diff">
      {/* By the button that was pressed. */}
      {error ? <Notice tone="danger" compact>{error}</Notice> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {leading ? <div className="mr-auto min-w-0">{leading}</div> : null}
        {count > 0 && (
          <ActionButton
            size="xs"
            variant={highCount > 0 ? "danger" : mediumCount > 0 ? "warning" : "secondary"}
            onClick={onToggleExpand}
            aria-expanded={expanded}
            aria-label={t(expanded ? "settingsClient.changesAria.collapse" : "settingsClient.changesAria.expand", { count })}
            data-pending-count={count}
            iconRight={<IconChevronDown aria-hidden className={expanded ? "rotate-180" : undefined} />}
          >
            <span>
              {count > 0
                ? (() => {
                    if (highCount > 0)
                      return t("settingsClient.changesCountHighRisk", { count, high: highCount });
                    if (mediumCount > 0)
                      return t("settingsClient.changesCountMediumRisk", { count, medium: mediumCount });
                    return t("settingsClient.changesCount", { count });
                  })()
                : ""}
            </span>
          </ActionButton>
        )}
        {/* Pressing Save right after editing a high-risk field would blur that
            field, mount its warning banner above this button and push the
            button out from under the pointer before mouseup, so the click was
            lost. Keeping focus where it is on mousedown avoids that shift;
            the high-risk confirm modal still guards the save. */}
        {/* Nothing changed in the section: nothing to save, and an enabled button that did nothing read as broken. */}
        <ActionButton variant={highCount > 0 ? "danger" : "primary"}
          onClick={onClick}
          onMouseDown={(event) => event.preventDefault()}
          disabled={saving || disabled}
          blockedReason={count === 0 ? t("settingsClient.saveNothingChanged") : undefined}
          data-component="save-button">
          {saving ? t("settingsClient.saving") : t("settingsClient.save")}
        </ActionButton>
      </div>
      {expanded && count > 0 && (
        <div data-inset=""
          data-component="diff-table"
          role="region"
          aria-label={t("settingsPage.unsavedChangesAria")}
          className="overflow-x-auto"
        >
          <table className="w-full text-xs max-sm:[&_:is(th,td)]:px-1.5 max-sm:[&_td]:wrap-anywhere">
            <thead className="border-b border-[var(--border)] bg-[var(--surface-elevated)] text-left text-xs text-[var(--text-muted)] light:bg-[var(--surface)]/70">
              <tr>
                <th className="px-3 py-2 font-medium">{t("settingsClient.diffTableField")}</th>
                <th className="px-3 py-2 font-medium">{t("settingsClient.diffTableOriginal")}</th>
                <th className="px-3 py-2 font-medium">{t("settingsClient.diffTableNew")}</th>
                <th className="px-3 py-2 font-medium">{t("settingsClient.diffTableRisk")}</th>
              </tr>
            </thead>
            <tbody>
              {pendingChanges.map((change) => (
                <tr
                  key={change.key}
                  data-pending-key={change.key}
                  data-pending-risk={change.riskLevel}
                  className="border-t border-[var(--border)] align-top"
                >
                  <td className="px-3 py-2 font-mono text-xs text-[var(--text-primary)]">{t(change.labelKey)}</td>
                  <td className="px-3 py-2 text-[var(--text-muted)] line-through">
                    {renderDiffValue(change.oldValue, t, 60, change.fieldType, change.options)}
                  </td>
                  <td className="px-3 py-2 text-[var(--text-primary)] light:text-[var(--accent)]">
                    {renderDiffValue(change.newValue, t, 60, change.fieldType, change.options)}
                  </td>
                  <td className="px-3 py-2">
                    <FieldRiskBadge level={change.riskLevel} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Pre-save confirmation dialog — shown only when at least one queued change
 * has riskLevel === "high".
 */
export function HighRiskConfirmModal({
  changes,
  onCancel,
  onConfirm,
}: {
  changes: PendingChange[];
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      size="lg"
      role="alertdialog"
      onClose={onCancel}
      busy={busy}
      icon={<AlertTriangle className="text-[var(--danger)]" />}
      title={t("settingsClient.confirmHighRiskTitle")}
      description={t("settingsClient.confirmHighRiskDescription", { count: changes.length })}
      panelProps={{ "data-component": "high-risk-confirm-modal", "data-testid": "high-risk-confirm-modal" }}
      footer={<>
        <ActionButton variant="secondary" onClick={onCancel} disabled={busy} data-action="cancel">
          {t("settingsClient.confirmCancel")}
        </ActionButton>
        <ActionButton
          variant="danger-solid"
          loading={busy}
          data-action="confirm"
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? t("settingsClient.saving") : t("settingsClient.confirmSaveAction")}
        </ActionButton>
      </>}
    >
      <ul className="space-y-2">
        {changes.map((change) => (
          <li key={change.key} data-inset="" className="border-[var(--danger-border)] p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-[var(--text-primary)]">{t(change.labelKey)}</span>
              <FieldRiskBadge level={change.riskLevel} />
            </div>
            <div className="mt-1.5 grid grid-cols-1 gap-1 text-xs sm:grid-cols-2">
              <div>
                <span className="mr-1.5 text-[var(--text-muted)]">{t("settingsClient.confirmOriginal")}</span>
                <span className="text-[var(--text-secondary)] line-through">
                  {renderDiffValue(change.oldValue, t, 40, change.fieldType, change.options)}
                </span>
              </div>
              <div>
                <span className="mr-1.5 text-[var(--text-muted)]">{t("settingsClient.confirmNew")}</span>
                <span className="text-[var(--danger)]">
                  {renderDiffValue(change.newValue, t, 40, change.fieldType, change.options)}
                </span>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
