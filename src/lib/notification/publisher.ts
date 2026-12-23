import { getNotificationBus } from "./bus";

export type WsNotification = {
	id: string;
	title: string;
	message: string;
	messageCode?: string | null;
	messageParams?: unknown;
	actionUrl?: string | null;
	teamId?: string | null;
	/** Absent from a server that is still on the release before. */
	isRead?: boolean;
	createdAt: string;
};

export type WsMessage =
	| { type: "connected"; userId: string }
	| { type: "notification"; data: WsNotification }
	| { type: "unread_count"; count: number; asOfUs?: number | string }
	| { type: "operation_tasks:updated" }
	| { type: "pong"; ts: number };

/** Keep data.id at the path read by every WebSocket instance during rolling upgrades. */
export function pushNotification(userId: string, id: string) {
	getNotificationBus().publish(userId, { type: "notification", data: { id } });
}

/** Only a subscriber with open sockets needs a database count and its read timestamp. */
export function pushUnreadCount(userId: string) {
	getNotificationBus().publish(userId, { type: "unread_count" });
}
