/**
 * React hook for WebSocket real-time notifications.
 * Delegates to the shared ref-counted single-socket `/ws` client store so
 * NotificationBell and /operation-tasks reuse ONE connection per tab.
 */
"use client";

import {
	useWsClientSnapshot,
	type WsMessage,
	type WsNotification,
} from "./ws-client-store";

export type { WsMessage, WsNotification };

type UseWsNotificationsReturn = {
	connected: boolean;
	lastNotification: WsNotification | null;
	unreadCount: number;
};

export function useWsNotifications(): UseWsNotificationsReturn {
	return useWsClientSnapshot();
}
