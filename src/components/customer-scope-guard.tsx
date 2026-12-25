"use client";

import { useEffect, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import {
  CUSTOMER_SCOPE_CHANNEL,
  CUSTOMER_SCOPE_LOCAL_EVENT,
  CUSTOMER_SCOPE_STORAGE_KEY,
  isCustomerScopeStale,
  parseCustomerScopeMessage,
  TAB_ID,
  type CustomerScopeMessage,
} from "@/lib/hooks/customer-scope";
import { ActionButton } from "./action-button";
import { Dialog } from "./ui/dialog";

/**
 * Blocks a tab whose pages were rendered for another customer than the one the session works in now.
 * `teamId` comes from the server render, so a reload (or any refresh that re-renders the layout) clears it.
 */
export function CustomerScopeGuard({ userId, teamId }: { userId: string; teamId: string | null }) {
  const { t } = useI18n();
  const reloadRef = useRef<HTMLButtonElement | null>(null);
  const [latest, setLatest] = useState<CustomerScopeMessage | null>(null);
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    const accept = (raw: unknown) => {
      const message = parseCustomerScopeMessage(raw);
      if (!message || message.tabId === TAB_ID || message.userId !== userId) return;
      setLatest((current) => (current && current.at > message.at ? current : message));
    };
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(CUSTOMER_SCOPE_CHANNEL);
      channel.onmessage = (event) => accept(event.data);
    } catch { channel = null; }
    const onStorage = (event: StorageEvent) => {
      if (event.key === CUSTOMER_SCOPE_STORAGE_KEY && event.newValue) accept(event.newValue);
    };
    // A tab that was still loading, frozen or restored from the back/forward cache got neither event: read the last
    // switch. One from before this page was asked for is part of what the server rendered; one made since may have
    // come after that render, before this component listened, and is told by the customer it names.
    const recheck = () => {
      if (document.visibilityState === "hidden") return;
      try {
        const stored = parseCustomerScopeMessage(window.localStorage.getItem(CUSTOMER_SCOPE_STORAGE_KEY));
        if (stored && stored.at > performance.timeOrigin) accept(stored);
      } catch { /* Storage blocked. */ }
    };
    recheck();
    const clear = () => setLatest(null);
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", recheck);
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener(CUSTOMER_SCOPE_LOCAL_EVENT, clear);
    return () => {
      channel?.close();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", recheck);
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener(CUSTOMER_SCOPE_LOCAL_EVENT, clear);
    };
  }, [userId]);

  const stale = isCustomerScopeStale(latest, userId, teamId);
  if (!stale || !latest) return null;
  const target = latest.teamId ? (latest.name ?? t("nav.customerLabel")) : t("nav.allCustomers");
  return (
    <Dialog
      open
      // Not dismissible: every write from this tab would land under the other customer.
      onClose={() => {}}
      busy
      closeOnBackdrop={false}
      role="alertdialog"
      initialFocusRef={reloadRef}
      backdrop="strong"
      panelProps={{ "data-testid": "customer-scope-stale" }}
      title={t("shell.customerScope.staleTitle")}
      description={t("shell.customerScope.staleDesc", { name: target })}
      footer={
        <ActionButton
          ref={reloadRef}
          variant="primary"
          loading={reloading}
          onClick={() => {
            setReloading(true);
            window.location.reload();
          }}
        >
          {t("shell.customerScope.reload")}
        </ActionButton>
      }
    />
  );
}
