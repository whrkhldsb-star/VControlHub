"use client";

import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { ListPanel, ListRow } from "@/components/page-shell";
import { RowActions } from "@/components/row-actions-menu";
import { StatusBadge } from "@/components/status-badge";
import { useToast } from "@/components/toast-provider";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import type { SignedInDevice } from "@/lib/auth/user-agent-label";
import { formatDateTime } from "@/lib/datetime/format";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatNotificationTimeAgo } from "@/lib/notification/time-ago";
import { useDeviceName } from "@/lib/ui/use-device-name";

type DeviceList = { devices: SignedInDevice[]; truncated: boolean };

/** Rows shown before "show all". */
const FIRST_ROWS = 10;

/**
 * The devices this account is signed in on (GET /api/account/sessions), the one in use first and marked. Signing
 * another one out asks nothing, since it can sign in again: a toast says so and its row goes. "Sign out
 * everywhere" stays its own card below, with its confirmation.
 */
export function SignedInDevices() {
  const { t, locale } = useI18n();
  const name = useDeviceName();
  const { addToast } = useToast();
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // "5 minutes ago" counts from when the list was read, not from each render.
  const [readAt, setReadAt] = useState(0);
  const list = useApiResource<DeviceList>({
    key: "account-sessions",
    fetcher: (signal) => api.get<DeviceList>("/api/account/sessions", { signal }),
    errorFallback: t("accountSecurity.devices.loadFailed"),
    onSuccess: () => setReadAt(Date.now()),
  });
  const devices = list.data?.devices ?? [];
  const others = devices.filter((device) => !device.current);
  const shown = showAll ? devices : devices.slice(0, FIRST_ROWS);

  const signOut = async (device: SignedInDevice | null) => {
    setBusy(device?.id ?? "others");
    try {
      const result = device
        ? await api.post<{ signedOut: number }>("/api/account/sessions/signout", { id: device.id })
        : await api.post<{ signedOut: number }>("/api/account/sessions/signout-others");
      const gone = new Set(device ? [device.id] : others.map((other) => other.id));
      list.setData((current) => current && { ...current, devices: current.devices.filter((entry) => !gone.has(entry.id)) });
      addToast("success", device
        ? t("accountSecurity.devices.signedOutOne", { name: name(device) })
        : t("accountSecurity.devices.signedOutOthers", { count: result.signedOut }));
    } catch (error) {
      addToast("error", getErrorMessage(error, t("accountSecurity.devices.signOutFailed")));
      // The list may have changed meanwhile (that device signed out by itself): show what is true now.
      void list.reload();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-card className="p-0">
      <ListPanel
        title={t("accountSecurity.devices.title")}
        count={list.data ? devices.length : undefined}
        description={t("accountSecurity.devices.description")}
        actions={others.length > 0 ? (
          <ActionButton size="sm" variant="secondary" loading={busy === "others"} disabled={busy !== null} onClick={() => void signOut(null)}>
            {t("accountSecurity.devices.signOutOthers")}
          </ActionButton>
        ) : null}
        empty={list.error && !list.data ? (
          <div className="p-4">
            <Notice tone="danger" title={t("accountSecurity.devices.loadFailed")} action={{ label: t("common.retry"), onClick: () => void list.reload() }}>
              {list.error}
            </Notice>
          </div>
        ) : !list.data ? (
          <InlineLoading className="p-6" label={t("accountSecurity.devices.loading")} />
        ) : undefined}
      >
        {shown.map((device) => (
          <ListRow key={device.id} className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0" title={device.userAgent ?? undefined}>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="ui-title-group">{name(device)}</h3>
                {device.current ? <StatusBadge tone="success">{t("accountSecurity.devices.thisDevice")}</StatusBadge> : null}
              </div>
              {/* Columns of one width, so that the addresses and times of all rows stand under one another. */}
              <dl className="mt-2 grid gap-x-6 gap-y-1 text-xs text-[var(--text-muted)] sm:grid-cols-[12rem_13rem_auto]">
                <div><dt className="inline">{t("accountSecurity.devices.address")}: </dt><dd className="inline font-mono text-[var(--text-secondary)]">{device.ip ?? t("accountSecurity.devices.addressUnknown")}</dd></div>
                <div><dt className="inline">{t("accountSecurity.devices.signedInAt")}: </dt><dd className="inline text-[var(--text-secondary)]">{formatDateTime(device.signedInAt, locale)}</dd></div>
                <div><dt className="inline">{t("accountSecurity.devices.lastSeen")}: </dt><dd className="inline text-[var(--text-secondary)]" title={formatDateTime(device.lastSeenAt, locale)}>
                  {device.current ? t("accountSecurity.devices.now") : formatNotificationTimeAgo(device.lastSeenAt, readAt, t, locale)}
                </dd></div>
              </dl>
            </div>
            {device.current ? null : (
              <RowActions
                name={name(device)}
                primary={{ label: t("accountSecurity.devices.signOut"), busy: busy === device.id, disabled: busy !== null && busy !== device.id, onSelect: () => void signOut(device) }}
                items={[]}
              />
            )}
          </ListRow>
        ))}
        {list.data && others.length === 0 ? (
          <p className="px-4 py-3 text-sm text-[var(--text-muted)] sm:px-5">{t("accountSecurity.devices.noOthers")}</p>
        ) : null}
        {devices.length > FIRST_ROWS ? (
          <div className="px-4 py-2 sm:px-5">
            <ActionButton size="sm" variant="ghost" onClick={() => setShowAll(!showAll)}>
              {showAll ? t("accountSecurity.devices.showFewer") : t("accountSecurity.devices.showAll", { count: devices.length })}
            </ActionButton>
          </div>
        ) : null}
        {/* compat(remove by 2027-03-31): sign-ins from before the list existed show once they are used; all have expired by then. */}
        {list.data ? <p className="px-4 py-3 text-xs text-[var(--text-muted)] sm:px-5">{t("accountSecurity.devices.fromBefore")}</p> : null}
        {list.data?.truncated ? (
          <p className="px-4 py-2 text-xs text-[var(--text-muted)] sm:px-5">{t("accountSecurity.devices.truncated", { count: devices.length })}</p>
        ) : null}
      </ListPanel>
    </div>
  );
}
