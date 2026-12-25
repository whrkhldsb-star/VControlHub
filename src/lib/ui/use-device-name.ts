"use client";

import { useCallback } from "react";

import { describeUserAgent, type DeviceLabel } from "@/lib/auth/user-agent-label";
import { useI18n } from "@/lib/i18n/use-locale";

/** The browser and the system of a device in the reader's language: "Chrome · Windows"; an unknown one says so. */
export function useDeviceName() {
  const { t } = useI18n();
  return useCallback((device: DeviceLabel) => t("accountSecurity.devices.name", {
    browser: t(`accountSecurity.devices.browser.${device.browser ?? "unknown"}`),
    system: t(`accountSecurity.devices.system.${device.system ?? "unknown"}`),
  }), [t]);
}

/**
 * The client of an access record: a browser by its name, a program ("curl/8.5.0", "aria2/1.37.0") by the first word
 * of what it calls itself, which says more than two unknowns.
 */
export function useClientName() {
  const deviceName = useDeviceName();
  return useCallback((userAgent: string | null) => {
    if (!userAgent) return null;
    const device = describeUserAgent(userAgent);
    return device.browser || device.system ? deviceName(device) : userAgent.trim().split(/\s/, 1)[0] || null;
  }, [deviceName]);
}
