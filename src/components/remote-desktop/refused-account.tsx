"use client";

import { useEffect, useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { InlineLoading } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { AccountUnlockFiled, WindowsAccountState } from "@/lib/rdp/windows-account-types";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { clockTime } from "./clock";

/** Where the server cannot say what is wrong, the page tries again this often, and for this long. */
const RETRY_MS = 60_000;
const RETRY_FOR_MS = 30 * 60_000;
/** Windows counts the lock in whole seconds: a moment later it is surely over. */
const UNLOCK_MARGIN_MS = 2_000;
/** Refused again although the lock should have been over: not sooner than this, whatever the server says is left. */
const NEXT_TRY_MS = 15_000;
/** After the command that lifts a lock was filed: how often the account is looked at, and how many times. A person's approval takes longer. */
const RUNS_AT_ONCE = { everyMs: 3_000, looks: 10 };
const WAITS_FOR_APPROVAL = { everyMs: 15_000, looks: RETRY_FOR_MS / 15_000 };

export type AccountRefusal = {
  /** The first refusal since the desktop was last shown, and how many there were. */
  since: number;
  count: number;
};

type Filed = AccountUnlockFiled & { looks: number };

/**
 * Windows refused the account of this desktop. That is mostly a lock, which ends by itself: the server's Agent says
 * so, until when and because of whom, and the page connects again then, or at once after the person lifted it here.
 * Trying meanwhile does no harm: Windows refuses a locked account before it looks at the password, and counts nothing.
 */
export function RefusedAccount({ serverId, refusal, onConnect }: { serverId: string; refusal: AccountRefusal; onConnect: () => void }) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const [readAt, setReadAt] = useState(now);
  const [unlocking, setUnlocking] = useState(false);
  const [filed, setFiled] = useState<Filed | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const { data: account, loading, error, reload } = useApiResource({
    key: serverId,
    fetcher: (signal) => api.get<WindowsAccountState>(`/api/servers/${encodeURIComponent(serverId)}/windows-account`, { signal }),
    onSuccess: () => setReadAt(Date.now()),
  });
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const unlocksAt = account?.state === "locked" && account.unlocksInSeconds !== null ? readAt + account.unlocksInSeconds * 1_000 : null;
  // A lock that has just ended is worth one try; an account refused again although nothing is held against it is not.
  const free = account?.state === "usable" && (refusal.count === 1 || filed !== null);
  const connectAt = unlocksAt !== null ? Math.max(unlocksAt + UNLOCK_MARGIN_MS, refusal.count > 1 ? readAt + NEXT_TRY_MS : 0)
    : free ? readAt
      : error && now - refusal.since < RETRY_FOR_MS ? readAt + RETRY_MS : null;
  const due = connectAt !== null && now >= connectAt;
  useEffect(() => { if (due) onConnect(); }, [due, onConnect]);

  const { everyMs, looks } = filed?.waitsForApproval ? WAITS_FOR_APPROVAL : RUNS_AT_ONCE;
  const looking = filed !== null && filed.looks < looks && account?.state === "locked";
  useEffect(() => {
    if (!looking) return;
    const timer = setInterval(() => {
      setFiled((current) => current && { ...current, looks: current.looks + 1 });
      void reload();
    }, everyMs);
    return () => clearInterval(timer);
  }, [looking, everyMs, reload]);

  const unlock = async () => {
    setUnlocking(true);
    setRefused(null);
    try {
      setFiled({ ...await api.post<AccountUnlockFiled>(`/api/servers/${encodeURIComponent(serverId)}/windows-account`, {}), looks: 0 });
    } catch (failure) {
      setRefused(getErrorMessage(failure, t("rdp.account.unlockFailed")));
    } finally {
      setUnlocking(false);
    }
  };

  const failures = (account?.failures ?? []).map(({ from, local, count }) => t(local ? "rdp.account.failure.program" : "rdp.account.failure.address", { from, count }));
  return (
    <div role="alert" data-popover data-testid="rdp-refused-account" className="absolute left-1/2 top-1/2 max-h-[calc(100%-1.5rem)] w-[min(28rem,calc(100%-1.5rem))] -translate-x-1/2 -translate-y-1/2 space-y-2 overflow-y-auto p-4 text-sm leading-6 text-[var(--text-secondary)]">
      <p className="font-medium text-[var(--text-primary)]">
        {account ? t(`rdp.account.${account.state}`, { account: account.account }) : t("rdp.error.accountRefused")}
      </p>
      {loading && !account ? <InlineLoading label={t("rdp.account.checking")} /> : null}
      {error ? <><p>{error}</p><p>{t(connectAt === null ? "rdp.account.retryOver" : "rdp.account.retrying")}</p></> : null}
      {account?.state === "locked" ? (
        <p>{unlocksAt === null ? t("rdp.account.unlocksByHand") : t("rdp.account.unlocksIn", { time: clockTime(Math.max(0, Math.ceil((unlocksAt - now) / 1_000))) })}</p>
      ) : null}
      {failures.length > 0 ? <p>{t("rdp.account.failures", { sources: failures.join(t("rdp.account.failure.separator")) })}</p> : null}
      {looking && filed.waitsForApproval ? <p>{t("rdp.account.unlockWaits")}</p> : null}
      {filed && !looking && account?.state === "locked" ? <p className="text-[var(--warning)]">{t("rdp.account.unlockSlow")}</p> : null}
      {refused ? <p className="text-[var(--danger)]">{refused}</p> : null}
      <div className="flex flex-wrap gap-2 pt-1">
        {account?.state === "locked" && account.canUnlock && !filed ? (
          <ActionButton variant="primary" loading={unlocking} onClick={() => void unlock()}>{t("rdp.account.unlock")}</ActionButton>
        ) : null}
        {looking && !filed.waitsForApproval ? <ActionButton variant="primary" loading disabled>{t("rdp.account.unlocking")}</ActionButton> : null}
        {filed && (filed.waitsForApproval || !looking) ? <ButtonLink variant="secondary" href={commandRequestHref(filed.commandId)}>{t("rdp.account.viewCommand")}</ButtonLink> : null}
        <ActionButton variant="secondary" onClick={onConnect}>{t("rdp.account.connectNow")}</ActionButton>
      </div>
    </div>
  );
}
