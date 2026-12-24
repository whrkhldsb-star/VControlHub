"use client";

import { useId } from "react";

import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { billingFormValues } from "@/lib/server/billing-form";
import { UI_INPUT } from "@/lib/ui/classes";
import { ServerBillingFields } from "./server-billing-fields";
import type { ServerOverviewDetailsServer } from "./server-overview-details";

type SavedCosts = Pick<ServerOverviewDetailsServer, "costAutoSync" | "costMonthlyAmount" | "costCurrency" | "costProvider" | "costLastSyncedAt" | "billing">;

/** What a server costs a month, when it expires and what traffic is included: of a new server, or as saved for `server`. */
export function ServerCostFields({ server }: { server?: SavedCosts }) {
  const { t, locale } = useI18n();
  const id = useId();
  return (
    <div className="space-y-3">
      <label className="flex items-start gap-3 text-sm text-[var(--text-secondary)]">
        <input
          name="costAutoSync"
          type="checkbox"
          defaultChecked={server?.costAutoSync}
          className="mt-1 h-4 w-4 rounded-lg border-[var(--border)] bg-[var(--input-bg)]"
        />
        <span>
          <span className="block font-medium text-[var(--text-primary)]">{t("serversPage.create.costAutoSync")}</span>
          <span className="text-xs text-[var(--text-muted)]">{t("serversPage.create.costHint")}</span>
        </span>
      </label>
      <div className="grid gap-3 sm:grid-cols-[1fr_120px]">
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor={`${id}-amount`}>{t("serversPage.create.costMonthlyAmount")}</label>
          <input
            id={`${id}-amount`}
            name="costMonthlyAmount"
            type="text"
            inputMode="decimal"
            defaultValue={server?.costMonthlyAmount ?? ""}
            placeholder="0.00"
            className={UI_INPUT}
          />
        </div>
        <div className="space-y-1.5">
          <label className="ui-label" htmlFor={`${id}-currency`}>{t("serversPage.create.costCurrency")}</label>
          <select id={`${id}-currency`} name="costCurrency" defaultValue={server?.costCurrency ?? "CNY"} className={UI_INPUT}>
            {(["CNY", "USD", "EUR", "JPY", "HKD"] as const).map((currency) => (
              <option key={currency} value={currency}>{currency}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor={`${id}-provider`}>{t("serversPage.create.costProvider")}</label>
        <input
          id={`${id}-provider`}
          name="costProvider"
          type="text"
          defaultValue={server?.costProvider ?? ""}
          placeholder={t("serversPage.create.costProviderPlaceholder")}
          className={UI_INPUT}
        />
      </div>
      {server?.costLastSyncedAt ? (
        <p className="text-xs text-[var(--text-muted)]">{t("serverCardActions.edit.costLastSynced", { time: formatDateTime(server.costLastSyncedAt, locale) })}</p>
      ) : null}
      <ServerBillingFields defaults={server ? billingFormValues(server.billing) : undefined} />
    </div>
  );
}
