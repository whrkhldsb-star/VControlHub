"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { ConfirmDialog } from "./confirm-dialog";

/** What switching the customer would end in this tab: an upload, unsaved changes, an open terminal. */
export type PendingCustomerSwitch = { label: string; summary: string };

/** Asks before a switch that ends work in progress. A rejected `onConfirm` is said in the dialog, which stays open. */
export function CustomerSwitchDialog({ pending, onCancel, onConfirm }: {
  pending: PendingCustomerSwitch | null;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      open={pending !== null}
      title={t("nav.customerSwitchConfirmTitle", { name: pending?.label ?? "" })}
      description={pending ? t("nav.customerSwitchConfirmDesc", { name: pending.label, items: pending.summary }) : undefined}
      cancelLabel={t("common.cancel")}
      confirmLabel={t("nav.customerSwitchConfirmButton")}
      errorFallback={t("nav.customerSwitchFailed")}
      closeOnBackdrop={false}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
