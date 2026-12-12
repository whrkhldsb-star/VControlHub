import { getNotificationBus } from "./bus";

export type WsNotification = {
	id: string;
	title: string;
	message: string;
	messageCode?: string | null;
	messageParams?: unknown;
	actionUrl?: string | null;
	teamId?: string | null;
	createdAt: string;
};

export type WsMessage =
	| { type: "connected"; userId: string }
	| { type: "notification"; data: WsNotification }
	| { type: "unread_count"; count: number; asOfUs?: number | string }
	| { type: "operation_tasks:updated" }
	| { type: "pong"; ts: number };

export function pushNotification(userId: string, data: WsNotification) {
	getNotificationBus().publish(userId, { type: "notification", data } satisfies WsMessage);
}

/** The database timestamp lets the browser discard out-of-order counts. */
export function pushUnreadCount(userId: string, count: number, asOfUs?: number | string) {
	getNotificationBus().publish(userId, {
		type: "unread_count", count, ...(asOfUs !== undefined ? { asOfUs } : {}),
	} satisfies WsMessage);
}
