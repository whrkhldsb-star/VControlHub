import { Prisma } from "@prisma/client";
import { isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { pushNotification, pushUnreadCount as pushCurrentUnreadCount } from "@/lib/notification/publisher";
import { createLogger } from "@/lib/logging";
import { NotFoundError } from "@/lib/errors";
import { timeDelivery } from "@/lib/logging/runtime-metrics";
import { backgroundCopyLocale } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { renderNotificationFallback, type NotificationMessage } from "./message";
import { serverUiT } from "@/lib/i18n/ui-catalogs.server";
import { permissionHoldersWhere } from "@/lib/auth/permission-holders";

import { isGoodNews, settleNotices } from "./settled";
import { pushWaitingCommand } from "./waiting-push";
import { customerInbox, inboxWhere, PLATFORM_ANNOUNCEMENT, type StoredNotification } from "./inbox";
export { getUnreadCount, listUserNotifications, readUnreadCount, STORED_NOTIFICATION_SELECT, type StoredNotification } from "./inbox";

const logger = createLogger("notification:service");

/* ── Types ────────────────────────────────────────────────── */

export type NotificationType =
	| typeof PLATFORM_ANNOUNCEMENT
	| "command_pending"
	| "command_approved"
	| "command_rejected"
	| "command_completed"
	| "command_failed"
	| "download_completed"
	| "download_failed"
	| "server_alert"
	| "alert_resolved"
	| "task_consecutive_failed"
	| "system"
	| "backup_completed"
	| "backup_failed"
	| "login_alert"
	| "cron_failed"
	| "playbook_failed"
	/** Free text sent by a playbook's "send notification" step. */
	| "playbook"
	/** A ticket past its SLA was raised one priority (written by the SLA sweep). */
	| "ticket_escalation"
	/** Cards of an AI conversation wait for its owner's confirmation (lib/ai/waiting-cards.ts). */
	| "ai_waiting"
	/** A ticket was assigned to the recipient, changed status, or got a reply (lib/ticket/notify.ts). */
	| "ticket_assigned"
	| "ticket_status"
	| "ticket_comment";

/**
 * Either an event `notice` (rendered per viewer locale; explicit title/message
 * override the stored fallback) or plain title/message text.
 */
type NotificationContent =
	| { notice: NotificationMessage; title?: string; message?: string }
	| { notice?: undefined; title: string; message: string };

export type CreateNotificationInput = NotificationContent & {
	userId: string;
	type: NotificationType;
	actionUrl?: string;
	/** A null stamp is private to administrators except for explicit platform announcements. */
	teamId?: string | null;
};

/**
 * Columns for a notification row: fallback text plus the optional event code.
 * The fallback is what a reader gets who cannot render the code (an API
 * client, an older page): in the process's language where it has one (the
 * worker: the platform default), never in the language of whoever happened to
 * trigger the notice.
 */
export function notificationContentData(content: NotificationContent) {
	const fallback = content.notice ? renderNotificationFallback(content.notice, backgroundCopyLocale() ?? "zh", serverUiT) : null;
	return {
		title: content.title ?? fallback?.title ?? "",
		message: content.message ?? fallback?.message ?? "",
		messageCode: content.notice?.code ?? null,
		messageParams: content.notice?.params ?? undefined,
	};
}

function notificationData(input: CreateNotificationInput) {
	return {
		userId: input.userId,
		type: input.type,
		...notificationContentData(input),
		actionUrl: input.actionUrl ?? null,
		teamId: input.teamId ?? null,
		isRead: isGoodNews(input.type),
	};
}

/**
 * One notice per delivery id, and whether this call was the one that stored it. `claim` keeps a durable delivery receipt
 * even when its recipient later clears the inbox.
 */
export async function createNotificationOnce(input: CreateNotificationInput, deliveryId: string, claim?: (tx: Prisma.TransactionClient) => Promise<boolean>): Promise<boolean> {
	const records = await prisma.$transaction(async tx => {
		if (claim && !await claim(tx)) return [];
		return tx.notification.createManyAndReturn({ data: { ...notificationData(input), id: deliveryId }, skipDuplicates: true });
	});
	if (records.length) await announceStoredNotifications(records);
	return records.length > 0;
}

export async function createNotification(input: CreateNotificationInput, deliveryId?: string, attempt?: { signal: AbortSignal; deadline: number; beforeInsert?: (tx: Prisma.TransactionClient) => Promise<void> }) {
	const data = notificationData(input);
	// A lost commit acknowledgement can be retried with the same run/step
	// key. Only the transaction that inserted the inbox row announces it.
	const insert = async (db: Prisma.TransactionClient) => {
		await attempt?.beforeInsert?.(db);
		attempt?.signal.throwIfAborted();
		const record = deliveryId
			? (await db.notification.createManyAndReturn({ data: { ...data, id: deliveryId }, skipDuplicates: true }))[0]
			: await db.notification.create({ data });
		attempt?.signal.throwIfAborted();
		if (attempt && Date.now() >= attempt.deadline) throw new Error("Notification deadline expired");
		return record;
	};
	const remaining = attempt && Math.max(1, attempt.deadline - Date.now());
	const record = remaining ? await prisma.$transaction(insert, { timeout: remaining, maxWait: remaining }) : await insert(prisma);
	if (!record) return prisma.notification.findUniqueOrThrow({ where: { id: deliveryId } });
	await announceStoredNotifications([record]);
	return record;
}

/**
 * Announce committed rows and invalidate the badge once per recipient. Only
 * the instance holding a socket can check the live inbox at delivery time.
 * A failed push leaves the stored rows available on the next load.
 */
export async function announceStoredNotifications(records: readonly StoredNotification[]): Promise<void> {
	for (const [userId, rows] of Map.groupBy(records, row => row.userId)) {
		try {
			await timeDelivery("in_app_ws", async () => {
				for (const row of rows) pushNotification(userId, row.id);
				pushCurrentUnreadCount(userId);
			});
		} catch (err) {
			logger.warn("WS push failed (user may be offline)", err);
		}
	}
}

async function mutateCustomerInbox(session: TeamSession, id: string | null, remove = false) {
	const rows = Prisma.sql`SELECT n.id ${customerInbox(session)} ${id === null ? Prisma.sql`AND NOT n."isRead"` : Prisma.sql`AND n.id = ${id}`}`;
	const count = remove ? await prisma.$executeRaw`DELETE FROM notifications WHERE id IN (${rows})`
		: await prisma.$executeRaw`UPDATE notifications SET "isRead" = true WHERE id IN (${rows})`;
	return { count };
}

export async function markAsRead(notificationId: string, session: TeamSession) {
	const result = !isGlobalTeamManager(session) ? await mutateCustomerInbox(session, notificationId) : await prisma.notification.updateMany({
		where: { ...inboxWhere(session), id: notificationId },
		data: { isRead: true },
	});
	if (result.count === 0) {
		throw new NotFoundError(t("backend.notification.notificationNotFoundOrForbidden"));
	}
	// Push updated unread count after marking as read (best-effort; DB already committed)
	try {
		await pushCurrentUnreadCount(session.userId);
	} catch (err) {
		logger.warn("WS unread push failed after markAsRead", err);
	}
	return result;
}

export async function markAllAsRead(session: TeamSession) {
	const result = !isGlobalTeamManager(session) ? await mutateCustomerInbox(session, null) : await prisma.notification.updateMany({
		where: { ...inboxWhere(session), isRead: false },
		data: { isRead: true },
	});
	// The count as it is now, not 0: a notification created while the update
	// ran is still unread, and a late "0" overwrote its badge.
	try {
		await pushCurrentUnreadCount(session.userId);
	} catch (err) {
		logger.warn("WS unread push failed after markAllAsRead", err);
	}
	return result;
}

export async function deleteNotification(notificationId: string, session: TeamSession) {
	const result = !isGlobalTeamManager(session) ? await mutateCustomerInbox(session, notificationId, true) : await prisma.notification.deleteMany({
		where: { ...inboxWhere(session), id: notificationId },
	});
	if (result.count === 0) {
		throw new NotFoundError(t("backend.notification.notificationNotFoundOrForbidden"));
	}
	// Push updated unread count after deletion (best-effort; DB already committed)
	try {
		await pushCurrentUnreadCount(session.userId);
	} catch (err) {
		logger.warn("WS unread push failed after deleteNotification", err);
	}
	return result;
}

/* ── Helpers: create notifications for specific events ────── */

/** `requesterToo`: an agent or a schedule filed it in the requester's name, and the requester may release it. */
export async function notifyCommandPending(
	requesterId: string,
	_commandTitle: string,
	teamId?: string | null,
	commandRequestId?: string | null,
	requesterToo = false,
) {
	// Approvers: platform administrators plus this customer's accounts allowed
	// to approve. A null-team (legacy) request only reaches administrators.
	const admins = await prisma.user.findMany({
		where: { status: { not: "DISABLED" }, AND: [permissionHoldersWhere("command:approve", teamId), permissionHoldersWhere("command:read", teamId)] },
		select: { id: true },
		take: 1000,
	});
	const actionUrl = commandRequestId ? `/requests?requestId=${encodeURIComponent(commandRequestId)}` : "/requests";
	const reviewers = admins.filter((admin) => requesterToo || admin.id !== requesterId);
	await Promise.all(
		reviewers.map((admin) =>
			createNotification({
				userId: admin.id,
				type: "command_pending",
				notice: { code: "commandPending", params: { titleKey: "notification.command.generic", ...(commandRequestId && { requestId: commandRequestId }) } },
				actionUrl,
				teamId: teamId ?? null,
			}),
		),
	);
	// With nobody else to tell, whoever filed it is at the page and decides there.
	if (reviewers.length > 0 && commandRequestId) await pushWaitingCommand(commandRequestId, actionUrl);
}

/**
 * What became of a command, for the person it was filed for. `approved` and `rejected` are somebody else's decision; a
 * command nobody else had to release is told of once, by its result. `automatic`: the AI ran it by itself, and the
 * result says so.
 */
export async function notifyCommandResult(
	requesterId: string,
	_commandTitle: string,
	status: "approved" | "rejected" | "completed" | "failed" | "cancelled",
	teamId?: string | null,
	commandRequestId?: string | null,
	automatic = false,
) {
	const typeMap = {
		approved: "command_approved" as NotificationType,
		rejected: "command_rejected" as NotificationType,
		completed: "command_completed" as NotificationType,
		failed: "command_failed" as NotificationType,
		// Reuse failed channel type for storage compatibility; the message code conveys cancel.
		cancelled: "command_failed" as NotificationType,
	};
	const codeMap = {
		approved: "commandApproved",
		rejected: "commandRejected",
		completed: automatic ? "commandAutoCompleted" : "commandCompleted",
		failed: automatic ? "commandAutoFailed" : "commandFailed",
		cancelled: "commandCancelled",
	} as const;
	const actionUrl = commandRequestId ? `/requests?requestId=${encodeURIComponent(commandRequestId)}` : "/requests";
	if (commandRequestId) await settleNotices({ commandRequestId });
	return createNotification({
		userId: requesterId,
		type: typeMap[status],
		notice: { code: codeMap[status], params: { titleKey: "notification.command.generic", ...(commandRequestId && { requestId: commandRequestId }) } },
		actionUrl,
		teamId: teamId ?? null,
	});
}

export async function notifyDownloadResult(
	userId: string,
	url: string,
	status: "completed" | "failed",
	/** Free text, or a notification-messages key shown in the viewer's language. */
	error?: string | { key: string },
	teamId?: string | null,
) {
	// Use only the hostname. Transfer URLs and errors quoting even a relative
	// request target can carry credentials into the stored and pushed copy.
	let source = "—";
	try {
		const parsed = new URL(url);
		if (["http:", "https:"].includes(parsed.protocol)) source = parsed.hostname;
	} catch { /* Malformed and legacy sources use the neutral label. */ }
	const reason = typeof error === "string" && /[/\\?#=]/.test(error) ? undefined : error;
	let notice: NotificationMessage = { code: "downloadCompleted", params: { url: source } };
	if (status === "failed") {
		notice = reason
			? { code: "downloadFailedWithReason", params: { url: source, ...(typeof reason === "string" ? { error: reason } : { errorKey: reason.key }) } }
			: { code: "downloadFailed", params: { url: source } };
	}
	return createNotification({
		userId,
		type: status === "completed" ? "download_completed" : "download_failed",
		notice,
		actionUrl: "/downloads",
		teamId: teamId ?? null,
	});
}

/** A scheduled task keeps failing, or its time passed while the platform was down. */
export async function notifyScheduledTaskTrouble(
	task: { createdById: string | null; teamId: string | null },
	notice: NotificationMessage & { code: "taskConsecutiveFailed" | "taskFailedOnce" | "taskMissed" },
) {
	const active = { status: { not: "DISABLED" as const } };
	const creator = task.createdById ? await prisma.user.findFirst({ where: { id: task.createdById, ...active }, select: { id: true } }) : null;
	// Nobody reads the notices of a closed account: then whoever may release the customer's commands is told.
	const readers = creator ? [creator] : await prisma.user.findMany({
		where: { ...active, AND: [permissionHoldersWhere("command:approve", task.teamId)] }, select: { id: true }, take: 1000,
	});
	await Promise.all(readers.map((reader) => createNotification({
		userId: reader.id, type: "task_consecutive_failed", notice, actionUrl: "/scheduled-tasks", teamId: task.teamId,
	})));
}
