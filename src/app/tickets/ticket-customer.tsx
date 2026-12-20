"use client";

import { useI18n } from "@/lib/i18n/use-locale";

export function TicketCustomer({ name, id }: { name?: string | null; id?: string }) {
  const { t } = useI18n();
  if (name === undefined) return null;
  return (
    <span id={id} className="block break-words text-sm font-medium text-[var(--accent)]">
      {name === null ? t("ticketsPage.noCustomer") : t("ticketsPage.customer", { name })}
    </span>
  );
}
