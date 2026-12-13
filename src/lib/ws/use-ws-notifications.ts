/**
 * React hook for WebSocket real-time notifications.
 * Delegates to the shared ref-counted single-socket `/ws` client store so
 * NotificationBell and /operation-tasks reuse ONE connection per tab.
 */
"use client";

import { useWsClientSnapshot, type WsClientSnapshot } from "./ws-client-store";

export function useWsNotifications(): WsClientSnapshot {
	return useWsClientSnapshot();
}
