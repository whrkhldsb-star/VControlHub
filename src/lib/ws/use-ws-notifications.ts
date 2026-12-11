/**
 * React hook for WebSocket real-time notifications.
 * Delegates to the shared ref-counted single-socket `/ws` client store so
 * NotificationBell and /operation-tasks reuse ONE connection per tab.
 */
"use client";

import {
	useWsClientSnapshot,
	type WsClientSnapshot,
	type WsMessage,
	type WsNotification,
} from "./ws-client-store";

export type { WsMessage, WsNotification };

export function useWsNotifications(): WsClientSnapshot {
	return useWsClientSnapshot();
}
