"use client";

import Link from "next/link";

import { useI18n } from "@/lib/i18n/use-locale";
import type { SetupChecklistItem } from "@/lib/dashboard/setup-checklist";
import { countPendingSetupItems } from "@/lib/dashboard/setup-checklist";
import { ActionButton } from "@/components/action-button";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import { Check } from "@/components/icons";

/** Where "hide the setup checklist" is remembered, per browser. */
export const SETUP_CHECKLIST_DISMISS_KEY = "vch.dashboard.setupChecklist.dismissed";
/** The key before it was scoped to the dashboard; a hidden checklist stays hidden across the rename. */
// compat(remove by 2027-06-30): one-time read of pre-preference localStorage dismiss key
const LEGACY_DISMISS_KEY = "vch.setupChecklist.dismissed";

function readDismissed(storage: Storage): boolean {
  const value = storage.getItem(SETUP_CHECKLIST_DISMISS_KEY);
  if (value !== null) return value === "1";
  return storage.getItem(LEGACY_DISMISS_KEY) === "1";
}

function useSetupChecklistDismissed(): boolean {
  return useBrowserStorageSnapshot(SETUP_CHECKLIST_DISMISS_KEY, readDismissed, false);
}

/** Bring a hidden checklist back (the dashboard header's "Show setup guide"). */
export function reopenSetupChecklist(): void {
  writeLocalStorageValue(SETUP_CHECKLIST_DISMISS_KEY, "0");
}

/**
 * The way back to a checklist someone hid: a quiet header action that shows only while steps remain and the
 * checklist is hidden.
 */
export function SetupChecklistReopenButton({ pending }: { pending: number }) {
  const { t } = useI18n();
  const dismissed = useSetupChecklistDismissed();
  if (!dismissed || pending === 0) return null;
  return (
    <ActionButton variant="ghost" onClick={reopenSetupChecklist}>
      {t("dashboard.setup.reopen", { count: pending })}
    </ActionButton>
  );
}

const ITEM_LABEL_KEY: Record<SetupChecklistItem["id"], string> = {
  servers: "dashboard.setup.item.servers",
  verifyServer: "dashboard.setup.item.verifyServer",
  alertRules: "dashboard.setup.item.alertRules",
  notificationOutbound: "dashboard.setup.item.notificationOutbound",
  backupSchedule: "dashboard.setup.item.backupSchedule",
  costMonthly: "dashboard.setup.item.costMonthly",
  costByPlatform: "dashboard.setup.item.costByPlatform",
  costEntries: "dashboard.setup.item.costByPlatform",
};

const ITEM_HINT_KEY: Record<SetupChecklistItem["id"], string> = {
  servers: "dashboard.setup.hint.servers",
  verifyServer: "dashboard.setup.hint.verifyServer",
  alertRules: "dashboard.setup.hint.alertRules",
  notificationOutbound: "dashboard.setup.hint.notificationOutbound",
  backupSchedule: "dashboard.setup.hint.backupSchedule",
  costMonthly: "dashboard.setup.hint.costMonthly",
  costByPlatform: "dashboard.setup.hint.costByPlatform",
  costEntries: "dashboard.setup.hint.costEntries",
};

type Props = {
  items: SetupChecklistItem[];
};

export function DashboardSetupChecklist({ items }: Props) {
  const { t } = useI18n();
  const dismissed = useSetupChecklistDismissed();

  const pending = countPendingSetupItems(items);
  if (pending === 0 || dismissed) return null;

  const dismiss = () => {
    writeLocalStorageValue(SETUP_CHECKLIST_DISMISS_KEY, "1");
  };

  const done = items.length - pending;
  const links = (group: SetupChecklistItem[]) => <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-px border-t border-[var(--border-subtle)]">
    {group.map(item => <li key={item.id} className="outline outline-1 outline-[var(--border-subtle)]">
      <Link href={item.href} className="group flex h-full items-start gap-2.5 px-4 py-3 text-sm hover:bg-[var(--surface-hover)]">
        <span aria-hidden className={`mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full ${item.done ? "bg-[var(--color-success-action)] text-white" : "border border-[var(--border-strong)]"}`}>
          {item.done && <Check size={11} strokeWidth={3} />}</span>
        <span><span className="block font-medium">{t(ITEM_LABEL_KEY[item.id])} <span className="sr-only">({t(item.done ? "ux.completed" : "ux.pending")})</span></span>
          <span className="mt-0.5 block text-xs leading-5 text-[var(--text-muted)]">{t(ITEM_HINT_KEY[item.id])}</span></span>
      </Link></li>)}
  </ul>;
  return (
    <section
      aria-label={t("dashboard.setup.title")}
      data-card
      className="mb-6 overflow-hidden !p-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 pb-3 pt-4 sm:px-5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-[var(--accent)]">
            {t("dashboard.setup.eyebrow")}
          </p>
          <h2 className="ui-title-section mt-0.5">
            {t("dashboard.setup.title")}
          </h2>
          <p className="mt-0.5 text-[13px] text-[var(--text-muted)]">
            {t("dashboard.setup.description", { count: pending })}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="hidden items-center gap-2 text-xs tabular-nums text-[var(--text-muted)] sm:flex" aria-hidden="true">
            <span className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--surface-elevated)]">
              <span className="block h-full rounded-full bg-[var(--color-action)]" style={{ width: `${Math.round((done / Math.max(items.length, 1)) * 100)}%` }} />
            </span>
            {done}/{items.length}
          </div>
          <ActionButton variant="ghost" onClick={dismiss}>
            {t("dashboard.setup.dismiss")}
          </ActionButton>
        </div>
      </div>

      {links(items.filter(item => !item.done))}
      {done > 0 && <details><summary className="cursor-pointer px-4 py-2 text-sm">{t("ux.completedSteps")} <span>{done}</span></summary>{links(items.filter(item => item.done))}</details>}
    </section>
  );
}
