"use client";

import { createElement, useCallback, useState, type MouseEvent } from "react";

import { CustomerSwitchDialog, type PendingCustomerSwitch } from "@/components/customer-switch-dialog";
import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { useSessionGate } from "@/lib/auth/session-context";
import { formatActiveWorkSummary, getActiveWorkSnapshot } from "@/lib/forms/active-work-guard";
import { getSafeNotificationActionUrl } from "@/lib/notification/action-url";
import { switchCustomer } from "@/lib/hooks/customer-scope";

type LinkedNotification = {
  teamId?: string | null;
  teamName?: string | null;
  actionUrl: string | null;
};

/**
 * Administrators receive notifications from every customer, while their pages
 * follow the selected customer. Opening a notification from another customer
 * first switches to that customer, so its link does not land on "not found".
 * Customer accounts only ever see their own customer: links open as usual.
 */
export function useNotificationLink() {
  const gate = useSessionGate();
  const { addToast } = useToast();
  const { t } = useI18n();
  const isAdmin = gate.roles.includes("admin");
  const currentTeamId = gate.currentTeamId ?? null;
  const [pendingSwitch, setPendingSwitch] = useState<(PendingCustomerSwitch & { teamId: string; name: string | null; href: string }) | null>(null);

  const runSwitch = useCallback(async (teamId: string, name: string | null, href: string) => {
    await switchCustomer(teamId, name);
    setPendingSwitch(null);
    // Every page follows the selected customer: force a full document reload
    // even when only the fragment differs so the new customer UI mounts cleanly.
    const targetUrl = new URL(href, window.location.href);
    const currentUrl = new URL(window.location.href);
    if (
      targetUrl.origin === currentUrl.origin &&
      targetUrl.pathname === currentUrl.pathname &&
      targetUrl.search === currentUrl.search
    ) {
      window.location.replace(href);
      window.location.reload();
    } else {
      window.location.assign(href);
    }
  }, []);

  const wouldSwitch = useCallback((notification: LinkedNotification) => {
    const teamId = notification.teamId;
    return Boolean(isAdmin && teamId && currentTeamId && teamId !== currentTeamId);
  }, [isAdmin, currentTeamId]);

  const onOpen = useCallback((notification: LinkedNotification) => (event: MouseEvent<HTMLAnchorElement>) => {
    const teamId = notification.teamId;
    // "All customers" and the matching customer already show the target.
    if (!isAdmin || !teamId || !currentTeamId || teamId === currentTeamId) return;
    event.preventDefault();
    const href = getSafeNotificationActionUrl(notification.actionUrl);
    const snapshot = getActiveWorkSnapshot();
    const name = notification.teamName ?? null;
    if (snapshot.hasAny) {
      setPendingSwitch({ teamId, name, href, label: name || t("nav.customerLabel"), summary: formatActiveWorkSummary(snapshot, t) });
      return;
    }
    runSwitch(teamId, name, href).catch((error: unknown) => addToast("error", getErrorMessage(error, t("nav.customerSwitchFailed"))));
  }, [addToast, isAdmin, currentTeamId, runSwitch, t]);

  const switchDialog = createElement(CustomerSwitchDialog, {
    pending: pendingSwitch,
    onCancel: () => setPendingSwitch(null),
    onConfirm: async () => { if (pendingSwitch) await runSwitch(pendingSwitch.teamId, pendingSwitch.name, pendingSwitch.href); },
  });

  return { showCustomer: isAdmin, wouldSwitch, onOpen, switchDialog };
}
