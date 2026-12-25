"use client";

import { useState, type ChangeEvent } from "react";
import { Notice } from "@/components/ui-primitives";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";

/** The customer a create form of this tab writes to, as the server rendered it. */
export type CreateTargetCustomer = {
  teamId: string | null;
  name: string | null;
  /**
   * A platform administrator in the all-customers view: the live customers a new VPS or SSH key may be created
   * for. The form then asks for one itself, instead of the administrator switching the sidebar customer first
   * (which reloaded the page and threw away everything typed so far).
   */
  options?: Array<{ id: string; name: string }>;
};

const LAST_CUSTOMER_KEY = "vch-last-server-customer";
const readLastCustomer = (storage: Storage) => storage.getItem(LAST_CUSTOMER_KEY) ?? "";

/** The customer picked in the all-customers view: the one of the last server added in this browser until another is. */
export function useTargetCustomerChoice(target: CreateTargetCustomer | undefined) {
  const [chosen, setChosen] = useState<string | null>(null);
  const last = useBrowserStorageSnapshot(LAST_CUSTOMER_KEY, readLastCustomer, "");
  return [chosen ?? (target?.options?.some(({ id }) => id === last) ? last : ""), setChosen] as const;
}

export function rememberCustomer(teamId: string) {
  if (teamId) writeLocalStorageValue(LAST_CUSTOMER_KEY, teamId);
}

/**
 * Names the customer a new VPS or SSH key will belong to and sends the id the
 * tab was rendered with. The active customer is a browser-wide cookie: without
 * the id, a tab left open across a switch in another tab would create the
 * resource under the other customer. The action compares it to the session.
 *
 * In the all-customers view (`options`) the customer is chosen here, as a required field named `targetTeamId`.
 */
export function CreateTargetCustomerField({
  target,
  idPrefix = "create",
  selectedTeamId,
  onSelectTeam,
}: {
  target?: CreateTargetCustomer;
  /** Keeps the select's id unique when two create forms share a page. */
  idPrefix?: string;
  /** Controlled choice of the all-customers select (the VPS form narrows its SSH keys to it). */
  selectedTeamId?: string;
  onSelectTeam?: (teamId: string) => void;
}) {
  const { t } = useI18n();
  if (!target) return null;
  const chooses = !target.teamId && (target.options?.length ?? 0) > 0;
  const fixedChoice = chooses && selectedTeamId && !onSelectTeam
    ? target.options?.find(customer => customer.id === selectedTeamId) : undefined;
  const selectId = `${idPrefix}-target-team`;
  return (
    <>
      <input type="hidden" name="expectedTeamId" value={target.teamId ?? ""} />
      {fixedChoice && <input type="hidden" name="targetTeamId" value={fixedChoice.id} />}
      {target.teamId || fixedChoice ? (
        <p className="text-xs text-[var(--text-secondary)]" data-testid="create-target-customer">
          {t("serversPage.create.targetCustomer")}
          {t("common.colon")}
          <strong className="font-semibold text-[var(--text-primary)]">{fixedChoice?.name ?? target.name ?? target.teamId}</strong>
        </p>
      ) : chooses ? (
        <div className="space-y-1.5" data-testid="create-target-customer">
          <label htmlFor={selectId} className="ui-label">{t("serversPage.create.targetCustomerChoose")}</label>
          <select
            id={selectId}
            name="targetTeamId"
            required
            className={UI_INPUT}
            {...(onSelectTeam
              ? { value: selectedTeamId ?? "", onChange: (event: ChangeEvent<HTMLSelectElement>) => onSelectTeam(event.target.value) }
              : { defaultValue: "" })}
          >
            <option value="">{t("serversPage.create.targetCustomerPlaceholder")}</option>
            {target.options!.map((customer) => (
              <option key={customer.id} value={customer.id}>{customer.name}</option>
            ))}
          </select>
          <p className="text-xs text-[var(--text-muted)]">{t("serversPage.create.targetCustomerChooseHint")}</p>
        </div>
      ) : (
        <Notice tone="warning" compact data-testid="create-target-customer">
          {t("serversPage.create.targetCustomerMissing")}
        </Notice>
      )}
    </>
  );
}
