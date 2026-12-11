// @vitest-environment node
/**
 * OP2 low-priority polish, shards 3 (files, shares, media, storage, image bed) and 4 (alerts, tickets,
 * notifications, backups, cost, status, E2E). One block per item, named by its id; the services run against a
 * mocked database, so what is asserted is the rule. The suites next to each module hold the longer scenarios.
 */
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, audit, guard } = vi.hoisted(() => {
	const fn = () => vi.fn();
	return {
		db: {
			$queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
			shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
			shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
			alertRule: { findFirst: fn(), findUnique: fn() },
			alertIncident: { findMany: fn() },
			mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
			fileEntry: { findMany: fn() },
			ticket: { findFirst: fn() },
			server: { findMany: fn() },
			commandRequest: { findMany: fn() },
			backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
			user: { count: fn(), findMany: fn() },
			job: { count: fn() },
			notification: { deleteMany: fn() },
			storageNode: { findMany: fn() },
			userStorageAccess: { findMany: fn() },
			deploymentRollbackRun: { findMany: fn() },
		},
		audit: vi.fn(),
		guard: { session: null as unknown },
	};
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/concurrency/advisory-lock", async importOriginal => ({
	...await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>(),
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
	tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
	lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/service", () => ({
	createNotification: vi.fn(async () => ({})),
	createNotificationOnce: vi.fn(async () => undefined),
	announceStoredNotifications: vi.fn(async () => undefined),
	notificationContentData: vi.fn(() => ({})),
	deleteNotification: vi.fn(),
	getUnreadCount: vi.fn(async () => 0),
	listUserNotifications: vi.fn(async () => []),
	markAllAsRead: vi.fn(),
	markAsRead: vi.fn(),
	STORED_NOTIFICATION_SELECT: {},
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: audit, writeAuditLog: audit }));
// The real guard authenticates; here it only hands the handler the session under test.
vi.mock("@/lib/http/api-guard", () => ({
	requestLocale: vi.fn(async () => "zh"),
	withApiRoute: vi.fn(async (request: Request, options: { bodySchema?: { safeParse: (raw: unknown) => { success: boolean; data?: unknown } } }, handler: (context: unknown) => Promise<Response>) => {
		let body: unknown;
		if (options.bodySchema) {
			const parsed = options.bodySchema.safeParse(await request.clone().json().catch(() => undefined));
			if (!parsed.success) return Response.json({ error: "VALIDATION_FAILED" }, { status: 400 });
			body = parsed.data;
		}
		try {
			return await handler({ session: guard.session, body });
		} catch (error) {
			return Response.json({ error: (error as Error).message }, { status: (error as { status?: number }).status ?? 500 });
		}
	}),
}));

const { entryEditable, getPreviewHref } = await import("@/app/files/file-entry-utils");
const { defaultArchiveName, getSelectionSummary, isValidArchiveName } = await import("@/app/files/file-list-model");
const { sharePreviewContentType, sharePreviewKind } = await import("@/lib/share-link/preview");
const { createShareDownloadTicket, readShareDownloadTicket, sharePasswordFingerprint } = await import("@/lib/share-link/download-ticket");
const shareService = await import("@/lib/share-link/service");
const { storageRootMatch } = await import("@/lib/storage/node-root");
const { folderCrumbs, isPublishableImageName } = await import("@/app/image-bed/storage-image-picker");
const { testSummary } = await import("@/app/alert-rules/use-alert-rule-actions");
const { summarizeTestDeliveries, updateAlertRule } = await import("@/lib/alert/service");
const { decodeAlertIncidentCursor, encodeAlertIncidentCursor, resolveAlertIncidentManually } = await import("@/lib/alert/incidents");
const { listTicketLinkCandidates } = await import("@/lib/ticket/timeline");
const { deleteBackupRecord, JOBS_READING_A_BACKUP, openBackupArtifact } = await import("@/lib/backup/record-actions");
const { restoreRunbookFile } = await import("@/app/backups/restore-backup-button");
const { scanMediaFromFileEntries } = await import("@/lib/media/service");
const notificationsRoute = await import("@/app/api/notifications/route");
const shareLinksRoute = await import("@/app/api/share-links/route");
const incidentsRoute = await import("@/app/api/alert-incidents/route");
const { isAutomaticMigration } = await import("../../../deploy/check-upgrade-migrations.mjs");

const ROOT = path.resolve(__dirname, "../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

/** The text of a `$queryRaw` tagged-template call, nested fragments included; values as `<value>`. */
function sqlText(call: unknown[]): string {
	const render = (value: unknown): string => {
		if (value && typeof value === "object" && "strings" in value && "values" in value) {
			const fragment = value as Prisma.Sql;
			return fragment.strings.map((part, index) => part + (index < fragment.values.length ? render(fragment.values[index]) : "")).join("");
		}
		return `<${String(value)}>`;
	};
	const [strings, ...values] = call as [ReadonlyArray<string>, ...unknown[]];
	return strings.map((part, index) => part + (index < values.length ? render(values[index]) : "")).join("").replace(/\s+/g, " ");
}

const admin = { userId: "u_admin", roles: ["admin" as const], currentTeamId: null };
const customerManager = { userId: "u_ops", roles: ["operator" as const], currentTeamId: "team_a" };

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S3-1: no Edit button for a read-only account", () => {
	const textFile = {
		id: "f1", name: "notes.txt", entryType: "FILE", mimeType: "text/plain", relativePath: "docs/notes.txt", sizeLabel: "1 KB", previewable: true,
		localEditable: true, directAccess: { mode: "managed-download", description: "" }, storageNode: { id: "node-1", name: "node", driver: "LOCAL" },
	};
	const editable = (href: string) => new URL(href, "https://hub.example").searchParams.get("editable");

	it("follows the caller's resolved write access, also for an entry listed without capabilities", () => {
		// The list resolves capabilities with storage:write as the fallback: unknown capabilities and no write
		// permission used to open the editor, and the save was refused.
		expect(editable(getPreviewHref({ ...textFile, capabilities: null }, { canWrite: false }))).toBeNull();
		expect(editable(getPreviewHref({ ...textFile, capabilities: null }, { canWrite: true }))).toBe("1");
		expect(entryEditable({ localEditable: false, capabilities: { canRead: true, canWrite: true, canDelete: true } }, true)).toBe(false);
	});

	it("checks the write access again on the server before the preview page offers editing", () => {
		const page = text("src/app/files/preview/page.tsx");
		expect(page).toContain('params?.editable === "1" && Boolean(fileEntryId) && await mayEditPreviewedFile(session, nodeId, relativePath)');
		expect(page).toContain('operation: "write"');
		expect(text("src/app/files/file-detail-panel.tsx")).toContain("getPreviewHref(detailEntry, { canWrite })");
	});
});

describe("S3-2: a reload keeps following running file operations", () => {
	it("asks once on mount which jobs are still running", () => {
		const controls = text("src/app/files/file-operation-controls.tsx");
		expect(controls).toMatch(/useEffect\(\(\) => \{\s+const controller = new AbortController\(\);\s+csrfFetch<\{ jobs\?: Job\[\] \}>\("\/api\/files\/operations"/);
		expect(controls).toContain("if (ACTIVE.includes(job.status)) seenActive.current.add(job.id);");
	});
});

describe("S3-3: archives on any node, folders included, under a chosen name", () => {
	const base = {
		name: "a", entryType: "FILE", relativePath: "a", sizeLabel: "", previewable: false, directAccessMode: "", directAccessDescription: "",
		storageNodeId: "n1", storageNodeName: "local", storageNodeDriver: "LOCAL", capabilities: { canRead: true, canWrite: true, canDelete: true },
	};
	const summary = (entries: Array<typeof base & { id: string }>) => getSelectionSummary({
		visibleFiles: entries, selectableFiles: entries, selectedIds: new Set(entries.map((entry) => entry.id)), selectedScopeMatches: true,
		fallbacks: { canEditLocalFiles: false, canDelete: false },
	});

	it("archives folders as well as files on a LOCAL node", () => {
		const result = summary([{ ...base, id: "f" }, { ...base, id: "d", name: "logs", entryType: "DIRECTORY" }]);
		expect(result.selectedEntriesCanCompress).toBe(true);
		expect(result.selectedEntriesCompressLocalOnly).toBe(false);
	});

	it("says why elsewhere instead of leaving the action out", () => {
		const result = summary([{ ...base, id: "s", storageNodeDriver: "SFTP" }]);
		expect(result.selectedEntriesCanCompress).toBe(false);
		expect(result.selectedEntriesCompressLocalOnly).toBe(true);
		expect(text("src/app/files/file-list-client.tsx")).toContain('t("filesPage.drive.compressLocalOnlyHint")');
	});

	it("proposes a name and accepts only what the API takes", () => {
		expect(defaultArchiveName(["logs"])).toBe("logs.tar.gz");
		expect(defaultArchiveName(["a", "b"], new Date("2026-12-10T08:09:10Z"))).toBe("archive-20261210-080910.tar.gz");
		expect(isValidArchiveName("backup-2026")).toBe(true);
		for (const bad of ["", "  ", "a/b", "a\\b", "..", "x".repeat(121)]) expect(isValidArchiveName(bad)).toBe(false);
	});
});

describe("S3-4: a preview-only link shows its file in the browser", () => {
	it("previews what the browser can show without running it, as plain text where it is text", () => {
		expect(sharePreviewKind("photo.JPG")).toBe("image");
		expect(sharePreviewKind("clip.mp4")).toBe("video");
		expect(sharePreviewKind("talk.mp3")).toBe("audio");
		expect(sharePreviewKind("report.pdf")).toBe("pdf");
		expect(sharePreviewKind("page.html")).toBe("text");
		expect(sharePreviewKind("logo.svg")).toBeNull();
		expect(sharePreviewKind("archive.zip")).toBeNull();
		// A shared .html or .js is its source, never a page that runs.
		expect(sharePreviewContentType("page.html")).toBe("text/plain; charset=utf-8");
		expect(sharePreviewContentType("photo.png")).toBe("image/png");
	});

	it("serves it inline only, refuses anything else, and never counts it as a download", () => {
		const route = text("src/app/api/share/[token]/route.ts");
		expect(route).toContain("if (previewOnly && (target.wantsArchive || !target.inline || !sharePreviewKind(");
		expect(route).toContain("if (!head && response.ok && !previewOnly) {");
		const page = text("src/app/share/[token]/page.tsx");
		expect(page).toContain("<SharePreview");
		expect(page).toContain("&inline=1");
	});
});

describe("S3-5: share links can be edited, and dead ones deleted", () => {
	it("ends every unlock made with a password that was changed", () => {
		const ticket = createShareDownloadTicket({ shareId: "s1", tokenHash: "h", passwordHash: "scrypt:aa:bb" });
		const grant = readShareDownloadTicket(ticket, "h");
		expect(grant).toEqual({ shareId: "s1", passwordFingerprint: sharePasswordFingerprint("scrypt:aa:bb") });
		expect(grant?.passwordFingerprint).not.toBe(sharePasswordFingerprint("scrypt:cc:dd"));
		// A ticket from before fingerprints carries none.
		expect(readShareDownloadTicket(createShareDownloadTicket({ shareId: "s1", tokenHash: "h" }), "h")?.passwordFingerprint).toBeNull();
	});

	it("changes an active link only, within the caller's customer and ownership", async () => {
		db.shareLink.findFirst.mockResolvedValueOnce({ id: "s1", revokedAt: null, expiresAt: null, permissionLevel: "download", name: "a", path: "docs/a.txt" });
		db.shareLink.updateMany.mockResolvedValueOnce({ count: 1 });
		db.shareLink.findUniqueOrThrow.mockResolvedValueOnce({ id: "s1", name: "Report", passwordHash: "scrypt:1:2" });
		const share = await shareService.updateShareLink("s1", { ...customerManager, roles: ["viewer"] as never }, { expiresInHours: 24, password: "new-secret", name: " Report " });
		expect(share).toEqual({ id: "s1", name: "Report", hasPassword: true });
		const lookup = db.shareLink.findFirst.mock.calls[0]![0];
		// Without share:manage only the caller's own links are in reach.
		expect(JSON.stringify(lookup.where)).toContain('"createdBy":"u_ops"');
		expect(JSON.stringify(lookup.where)).toContain('"teamId":"team_a"');
		const write = db.shareLink.updateMany.mock.calls[0]![0];
		expect(write.data).toMatchObject({ name: "Report", expiresAt: expect.any(Date) });
		expect(write.data.passwordHash).toMatch(/^scrypt:/);
		// Written only while still live: a revocation that came first stands.
		expect(JSON.stringify(write.where)).toContain('"revokedAt":null');

		db.shareLink.findFirst.mockResolvedValueOnce({ id: "s2", revokedAt: new Date(), expiresAt: null, permissionLevel: "download", name: "b", path: "b" });
		await expect(shareService.updateShareLink("s2", admin, { maxDownloads: 3 })).rejects.toMatchObject({ status: 400 });
		db.shareLink.findFirst.mockResolvedValueOnce({ id: "s3", revokedAt: null, expiresAt: null, permissionLevel: "preview", name: "c", path: "c" });
		await expect(shareService.updateShareLink("s3", admin, { password: "x" })).rejects.toMatchObject({ status: 400 });
	});

	it("deletes the record of a revoked or expired link, never of an active one", async () => {
		db.shareLink.deleteMany.mockResolvedValueOnce({ count: 1 });
		await expect(shareService.deleteShareLink("s1", admin)).resolves.toEqual({ id: "s1", deleted: true });
		expect(JSON.stringify(db.shareLink.deleteMany.mock.calls[0]![0].where)).toContain('"revokedAt":{"not":null}');

		db.shareLink.deleteMany.mockResolvedValueOnce({ count: 0 });
		db.shareLink.findFirst.mockResolvedValueOnce({ id: "live" });
		await expect(shareService.deleteShareLink("live", admin)).rejects.toMatchObject({ status: 400 });
	});

	it("cleans up every inactive link in batches", async () => {
		const links = [{ id: "a", teamId: "team_a" }, { id: "b", teamId: "team_a" }];
		db.shareLink.findMany.mockResolvedValueOnce(links).mockResolvedValueOnce(links);
		db.shareAccessLog.findMany.mockResolvedValue([]);
		db.team.findFirst.mockResolvedValue({ name: "Team A" });
		await expect(shareService.purgeInactiveShareLinks(customerManager, "expired")).rejects.toMatchObject({ status: 409 });
		const consent = await shareService.previewInactiveSharePurge(customerManager, "expired");
		expect(consent).toMatchObject({ links: 2, customers: 1, allCustomers: false, teamId: "team_a" });
		expect(db.shareLink.deleteMany).not.toHaveBeenCalled();
		db.shareLink.deleteMany.mockResolvedValueOnce({ count: 2 });
		await expect(shareService.purgeInactiveShareLinks(customerManager, "expired", consent)).resolves.toEqual({ deleted: 2, scope: "expired" });
		expect(audit).toHaveBeenCalledWith(expect.objectContaining({ teamId: "team_a", action: "share-link.purge" }), db);
		expect(JSON.stringify(db.shareLink.findMany.mock.calls[0]![0].where)).toContain('"expiresAt":{"lte"');
	});

	it("edits through PATCH with share:manage and audits what changed, never the password", async () => {
		guard.session = admin;
		db.shareLink.findFirst.mockResolvedValueOnce({ id: "s1", revokedAt: null, expiresAt: null, permissionLevel: "download", name: "a", path: "a" });
		db.shareLink.updateMany.mockResolvedValueOnce({ count: 1 });
		db.shareLink.findUniqueOrThrow.mockResolvedValueOnce({ id: "s1", name: "a", passwordHash: null });
		const response = await shareLinksRoute.PATCH(new Request("https://hub.test/api/share-links", { method: "PATCH", body: JSON.stringify({ id: "s1", password: null, maxDownloads: null }) }));
		expect(response.status).toBe(200);
		expect(audit).toHaveBeenCalledWith("u_admin", "share-link.update", { shareId: "s1", maxDownloads: null, password: "removed" }, undefined, null);
		const empty = await shareLinksRoute.PATCH(new Request("https://hub.test/api/share-links", { method: "PATCH", body: JSON.stringify({ id: "s1" }) }));
		expect(empty.status).toBe(400);
	});
});

describe("S3-6: the media scan writes a page at once", () => {
	it("inserts the new rows in one statement and updates only rows that changed", async () => {
		db.storageNode.findMany.mockResolvedValue([]);
		db.userStorageAccess.findMany.mockResolvedValue([]);
		db.fileEntry.findMany
			.mockResolvedValueOnce([
				{ id: "new", name: "a.png", relativePath: "a.png", storageNodeId: "n1", mimeType: "image/png", size: BigInt(1) },
				{ id: "moved", name: "b.mp4", relativePath: "videos/b.mp4", storageNodeId: "n1", mimeType: "video/mp4", size: BigInt(2) },
				{ id: "same", name: "c.mp3", relativePath: "c.mp3", storageNodeId: "n1", mimeType: "audio/mpeg", size: BigInt(3) },
			])
			.mockResolvedValue([]);
		db.mediaItem.findMany
			.mockResolvedValueOnce([
				{ id: "m_moved", fileEntryId: "moved", name: "b.mp4", relativePath: "b.mp4", mimeType: "video/mp4", mediaType: "video", size: BigInt(2), storageNodeId: "n1" },
				{ id: "m_same", fileEntryId: "same", name: "c.mp3", relativePath: "c.mp3", mimeType: "audio/mpeg", mediaType: "audio", size: BigInt(3), storageNodeId: "n1" },
			])
			.mockResolvedValue([]);
		db.mediaItem.createMany.mockImplementation(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
		db.mediaItem.updateMany.mockResolvedValue({ count: 1 });
		db.mediaItem.deleteMany.mockResolvedValue({ count: 0 });

		const result = await scanMediaFromFileEntries("u1");

		expect(result).toMatchObject({ scanned: 3, upserted: 3, created: 1, updated: 1, unchanged: 1, byType: { image: 1, video: 1, audio: 1 } });
		expect(db.mediaItem.createMany).toHaveBeenCalledOnce();
		expect(db.mediaItem.updateMany).toHaveBeenCalledOnce();
		expect(db.mediaItem.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: "m_moved" }, data: { relativePath: "videos/b.mp4" } });
	});

	it("follows a durable job's named stages while preserving the legacy split requests", () => {
		const button = text("src/app/media/media-scan-button.tsx");
		expect(button).toContain('"/api/media?job=1"');
		for (const stage of ["indexing", "scanning"]) expect(button).toContain(`mediaScanButton.stage.${stage}`);
		expect(text("src/app/api/media/route.ts")).toContain('if (search.get("scan") === "0") {');
		expect(text("src/app/api/media/route.ts")).toContain('search.get("index") !== "0"');
	});
});

describe("S3-7: a health probe and an edit of the node do not collide", () => {
	it("guards the probe result by the node's root, not by updatedAt", () => {
		const root = { basePath: "/srv", driver: "LOCAL", host: null, port: null, username: null, serverId: null, webdavConfigEncrypted: null } as const;
		expect(storageRootMatch({ ...root, name: "renamed", updatedAt: new Date() } as never)).toEqual(root);
		const service = text("src/lib/storage/service-nodes.ts");
		expect(service).toContain("where: { id: storageNodeId, ...storageRootMatch(node), ...(session ? teamWhere(session) : {}) },");
		expect(service).not.toContain("where: { id: storageNodeId, updatedAt: node.updatedAt");
	});
});

describe("S3-8: Enter on an emptied box leaves the search on the search page too", () => {
	it("resets the content results and keeps Enter working on an emptied box", () => {
		const search = text("src/app/files/unified-file-search.tsx");
		expect(search).toMatch(/if \(!query\) \{\s+content\.reset\(\);\s+return;\s+\}/);
		expect(search).toContain("disabled={(!searchInput.trim() && !content.state.lastQuery) || content.state.loading}");
	});
});

describe("S3-9: the image to publish is picked, not typed", () => {
	it("offers the image types publish-from-storage takes, and walks folders", () => {
		expect(isPublishableImageName("a.webp")).toBe(true);
		expect(isPublishableImageName("a.SVG")).toBe(false);
		expect(isPublishableImageName("notes.txt")).toBe(false);
		expect(folderCrumbs("a/b/c")).toEqual([{ name: "a", path: "a" }, { name: "b", path: "a/b" }, { name: "c", path: "a/b/c" }]);
		expect(text("src/app/image-bed/image-bed-grid-and-modals.tsx")).toContain("<StorageImagePicker");
		// The file manager's own listing: the account's read access, on the node of its customer.
		expect(text("src/app/image-bed/storage-image-picker.tsx")).toContain("/api/files/list?");
	});
});

describe("S4-1 and S4-3: incidents follow \"check now\", and an action forgets an earlier error", () => {
	it("reloads incidents after evaluating, and clears the error when acknowledging or resolving", () => {
		const actions = text("src/app/alert-rules/use-alert-rule-actions.ts");
		expect(actions).toContain("await Promise.all([refresh(), loadIncidents()]);");
		const resolveStart = actions.indexOf("const resolveIncident = useCallback(");
		expect(actions.slice(resolveStart, actions.indexOf("await csrfFetch(", resolveStart))).toContain("setActionError(null);");
	});
});

describe("S4-2: a test send that reached nobody is not a success", () => {
	it("tells sent, partial, failed and skipped apart, in the API and on the page", () => {
		expect(summarizeTestDeliveries([{ status: "sent" }, { status: "skipped" }])).toBe("sent");
		expect(summarizeTestDeliveries([{ status: "sent" }, { status: "failed" }])).toBe("partial");
		expect(summarizeTestDeliveries([{ status: "failed" }, { status: "skipped" }])).toBe("failed");
		expect(summarizeTestDeliveries([{ status: "skipped" }])).toBe("skipped");
		expect(summarizeTestDeliveries([])).toBe("skipped");
		for (const deliveries of [[{ status: "skipped" as const }], [{ status: "failed" as const }], [{ status: "sent" as const }, { status: "failed" as const }]]) {
			expect(testSummary(deliveries)).toBe(summarizeTestDeliveries(deliveries));
		}
		expect(text("src/app/alert-rules/alert-rules-sections.tsx")).toContain('t("alertRulesPage.testResult.nothingDelivered")');
	});
});

describe("S4-4: an acknowledged incident is not waiting for its channels", () => {
	it("answers no pending channels for an incident a person has acknowledged or resolved", async () => {
		guard.session = admin;
		const row = (status: string) => ({
			id: `i_${status}`, fingerprint: "f", ruleId: "r1", rule: { id: "r1", name: "cpu", escalationMinutes: 30, onCallUserIds: [], teamId: null },
			serverId: null, serverName: "web", metric: "cpu_usage", operator: "gte", threshold: 90, value: 95, status, level: 1, title: "t", message: "m",
			acknowledgedAt: null, acknowledgedBy: null, escalatedAt: null, lastNotifiedAt: null, pendingNotifyChannels: ["email"],
			nextNotifyAt: null, lastNotifyError: "smtp down", resolvedAt: null, createdAt: new Date("2026-12-01T00:00:00Z"),
		});
		db.alertIncident.findMany.mockResolvedValueOnce([row("OPEN"), row("ACKNOWLEDGED")]);
		const response = await incidentsRoute.GET(new Request("https://hub.test/api/alert-incidents"));
		const body = await response.json() as { incidents: Array<{ status: string; pendingNotifyChannels: string[] }>; nextCursor: string | null };
		expect(body.incidents.map((incident) => [incident.status, incident.pendingNotifyChannels])).toEqual([["OPEN", ["email"]], ["ACKNOWLEDGED", []]]);
		expect(body.nextCursor).toBeNull();
	});
});

describe("S4-5: a customer keeps the channels a platform administrator granted", () => {
	it("is refused only for adding a platform channel, not for keeping one", async () => {
		const existing = (channels: string[]) => ({
			teamId: "team_a", updatedAt: new Date(), metric: "cpu_usage", operator: "gte", threshold: 90, webhookUrl: null,
			enabled: true, playbookIds: [], serverIds: [], notifyChannels: channels,
		});
		db.alertRule.findFirst.mockResolvedValueOnce(existing(["in_app", "email"]));
		// Past the channel check, the edit reaches its transaction: stopped there on purpose.
		db.$transaction.mockRejectedValueOnce(new Error("reached the write"));
		await expect(updateAlertRule("r1", { threshold: 80, notifyChannels: ["in_app", "email"] }, customerManager)).rejects.toThrow("reached the write");

		db.alertRule.findFirst.mockResolvedValueOnce(existing(["in_app", "email"]));
		await expect(updateAlertRule("r1", { notifyChannels: ["in_app", "email", "telegram"] }, customerManager)).rejects.toThrow(/平台管理员|platform administrator/);
	});
});

describe("S4-6: incidents can be resolved by hand, and listed past the first 100", () => {
	it("pages with a cursor the list can read back, and refuses one it did not make", () => {
		const cursor = { status: "ACKNOWLEDGED" as const, level: 2, createdAt: new Date("2026-12-01T10:00:00.123Z"), id: "inc_9" };
		expect(decodeAlertIncidentCursor(encodeAlertIncidentCursor(cursor))).toEqual(cursor);
		for (const bad of ["", "!!", Buffer.from(JSON.stringify(["CLOSED", 1, "2026-01-01T00:00:00Z", "x"])).toString("base64url")]) {
			expect(decodeAlertIncidentCursor(bad)).toBeNull();
		}
	});

	it("resolves the round the person saw, inside the same reach as an acknowledgement", async () => {
		const openedAt = new Date("2026-12-01T00:00:00Z");
		db.$queryRaw
			.mockResolvedValueOnce([{ id: "inc_1", status: "ACKNOWLEDGED", createdAt: openedAt, teamId: "team_a" }])
			.mockResolvedValueOnce([{ id: "inc_1", status: "RESOLVED", createdAt: openedAt, teamId: "team_a" }]);
		await expect(resolveAlertIncidentManually({ incidentId: "inc_1", userId: "u_ops", openedAt, session: customerManager })).resolves.toMatchObject({ status: "RESOLVED" });
		const update = sqlText(db.$queryRaw.mock.calls[1]!);
		expect(update).toContain(`SET status = 'RESOLVED'`);
		expect(update).toContain(`"pendingNotifyChannels" = ARRAY[]::text[]`);
		expect(update).toContain(`r."teamId" = <team_a>`);

		db.$queryRaw.mockResolvedValueOnce([{ id: "inc_1", status: "OPEN", createdAt: new Date("2026-12-02T00:00:00Z"), teamId: "team_a" }]);
		await expect(resolveAlertIncidentManually({ incidentId: "inc_1", userId: "u_ops", openedAt, session: customerManager })).rejects.toMatchObject({ status: 409 });
	});

	it("audits a manual resolution under its own action", () => {
		expect(text("src/app/api/alert-incidents/route.ts")).toContain('"alert_incident.resolve"');
	});
});

describe("S4-8: a ticket is linked by picking, not by typing internal ids", () => {
	it("offers the servers of the ticket's own customer that the caller may read", async () => {
		db.ticket.findFirst.mockResolvedValueOnce({ id: "t1", teamId: "team_a" });
		db.server.findMany.mockResolvedValueOnce([{ id: "srv1", name: "web-1", host: "10.0.0.1" }]);
		const result = await listTicketLinkCandidates({ ticketId: "t1", kind: "server", q: "web_%", session: { ...customerManager, roles: ["operator"] } });
		expect(result).toEqual([{ id: "srv1", label: "web-1", detail: "10.0.0.1" }]);
		const where = JSON.stringify(db.server.findMany.mock.calls[0]![0].where);
		expect(where).toContain('"teamId":"team_a"');
		// The typed text is matched as text, not as LIKE wildcards.
		expect(where).toContain("web\\\\_\\\\%");
	});

	it("hides a command title made from the command text from someone who may not read the command", async () => {
		db.ticket.findFirst.mockResolvedValueOnce({ id: "t1", teamId: "team_a" });
		db.commandRequest.findMany.mockResolvedValueOnce([
			{ id: "c1", title: "rm -rf /tmp/cache", command: "rm -rf /tmp/cache", status: "COMPLETED", createdAt: new Date("2026-12-01T00:00:00Z"), requesterId: "someone_else", origin: null, idempotencyKey: null },
		]);
		const [candidate] = await listTicketLinkCandidates({ ticketId: "t1", kind: "command", session: { userId: "u_reader", roles: ["viewer"], currentTeamId: "team_a", permissions: ["command:read", "ticket:manage"] } });
		expect(candidate).toMatchObject({ id: "c1", label: "", titleHidden: true, detail: "COMPLETED" });
	});
});

describe("S4-9: notifications read and kept current", () => {
	it("deletes the read notifications of the caller's inbox, and nothing unread", async () => {
		guard.session = customerManager;
		db.$executeRaw.mockResolvedValueOnce(4);
		const response = await notificationsRoute.PATCH(new Request("https://hub.test/api/notifications", { method: "PATCH", body: JSON.stringify({ action: "deleteRead" }) }));
		await expect(response.json()).resolves.toEqual({ success: true, deleted: 4 });
		const statement = sqlText(db.$executeRaw.mock.calls[0]!);
		expect(statement).toContain(`AND n."isRead"`);
		expect(statement).toContain(`n."userId" = <u_ops>`);
		expect(audit).toHaveBeenCalledWith("u_ops", "notification.delete", { scope: "read", deleted: 4 }, undefined, "team_a");

		guard.session = admin;
		db.notification.deleteMany.mockResolvedValueOnce({ count: 2 });
		await notificationsRoute.PATCH(new Request("https://hub.test/api/notifications", { method: "PATCH", body: JSON.stringify({ action: "deleteRead" }) }));
		expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: { userId: "u_admin", isRead: true } });
	});

	it("moves relative times on while the page is open", () => {
		expect(text("src/app/notifications/notification-list-client.tsx")).toContain("window.setInterval(() => setNowMs(Date.now()), 60_000)");
	});
});

describe("S4-10: one backup can be downloaded or deleted", () => {
	it("hands out a completed backup's file, from inside the backup root only, to a platform administrator", async () => {
		const projectRoot = await mkdtemp(path.join(tmpdir(), "op2-backup-"));
		try {
			await mkdir(path.join(projectRoot, "backups"), { recursive: true });
			await writeFile(path.join(projectRoot, "backups", "db.sql.gz"), "backup-bytes");
			const record = { id: "b1", teamId: null, status: "COMPLETED", filePath: "db.sql.gz", type: "DATABASE", updatedAt: new Date(), createdBy: "u_admin" };
			db.backupRecord.findFirst.mockResolvedValue(record);
			db.user.count.mockResolvedValueOnce(1);
			const artifact = await openBackupArtifact({ id: "b1", session: admin, projectRoot });
			expect(artifact).toMatchObject({ fileName: "db.sql.gz", size: 12 });

			// The platform's backups hold every customer: nobody else gets them.
			db.user.count.mockResolvedValueOnce(0);
			await expect(openBackupArtifact({ id: "b1", session: admin, projectRoot })).rejects.toMatchObject({ status: 403 });
			db.backupRecord.findFirst.mockResolvedValue({ ...record, status: "RUNNING" });
			db.user.count.mockResolvedValueOnce(1);
			await expect(openBackupArtifact({ id: "b1", session: admin, projectRoot })).rejects.toMatchObject({ status: 400 });
			db.backupRecord.findFirst.mockResolvedValue({ ...record, filePath: "../outside.sql.gz" });
			db.user.count.mockResolvedValueOnce(1);
			await expect(openBackupArtifact({ id: "b1", session: admin, projectRoot })).rejects.toMatchObject({ status: 400 });
		} finally {
			await rm(projectRoot, { recursive: true, force: true });
		}
	});

	it("deletes a finished backup and its file the way the retention clean-up does, and not while a job reads it", async () => {
		const projectRoot = await mkdtemp(path.join(tmpdir(), "op2-backup-"));
		try {
			await mkdir(path.join(projectRoot, "backups"), { recursive: true });
			const file = path.join(projectRoot, "backups", "files.tar.gz");
			await writeFile(file, "x");
			const record = { id: "b2", teamId: null, status: "FAILED", filePath: "files.tar.gz", type: "FILES", updatedAt: new Date(), createdBy: "u_admin" };
			db.backupRecord.findFirst.mockResolvedValue(record);
			db.user.count.mockResolvedValue(1);

			db.$queryRaw.mockResolvedValueOnce([{ held: false }]);
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).rejects.toMatchObject({ status: 409 });
			expect(db.job.count).not.toHaveBeenCalled();
			db.$queryRaw.mockResolvedValueOnce([{ held: true }]);
			db.job.count.mockResolvedValueOnce(1);
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).rejects.toMatchObject({ status: 409 });

			db.job.count.mockResolvedValueOnce(0);
			db.backupRecord.updateMany.mockResolvedValueOnce({ count: 1 });
			db.backupRecord.deleteMany.mockResolvedValueOnce({ count: 1 });
			db.$queryRaw.mockResolvedValueOnce([{ held: true }]).mockResolvedValueOnce([{ used: false }]);
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).resolves.toMatchObject({ id: "b2", outcome: "deleted" });
			expect(db.backupRecord.updateMany.mock.calls[0]![0]).toMatchObject({ where: { id: "b2", status: "FAILED" }, data: { status: "PRUNING" } });
			await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });

			db.backupRecord.findFirst.mockResolvedValue({ ...record, status: "RUNNING" });
			await expect(deleteBackupRecord({ id: "b2", session: admin, projectRoot })).rejects.toMatchObject({ status: 400 });
		} finally {
			await rm(projectRoot, { recursive: true, force: true });
		}
	});

	it("waits for the same jobs the worker runs against a backup", () => {
		const worker = text("src/lib/backup/job-worker.ts");
		for (const type of JOBS_READING_A_BACKUP) expect(worker).toContain(`"${type}"`);
		expect(worker).toContain(`BACKUP_DRILL_JOB_TYPE = "backup.drill"`);
		expect(worker).toContain(`BACKUP_RESTORE_JOB_TYPE = "backup.restore"`);
		expect(worker).toContain(`BACKUP_OFFSITE_SYNC_JOB_TYPE = "backup.offsite-sync"`);
	});

	it("saves the offline restore steps as a file, and warns before the step that stops the page", () => {
		const file = restoreRunbookFile("Offline restore steps", [{ label: "Stop services", command: "systemctl stop vch" }], "cl/../x y");
		expect(file).toEqual({ name: "restore-clxy.txt", text: "# Offline restore steps\n\n# 1. Stop services\nsystemctl stop vch\n" });
		const dialog = text("src/app/backups/restore-backup-button.tsx");
		expect(dialog.indexOf('data-testid="restore-stop-warning"')).toBeLessThan(dialog.indexOf("{steps.map((step) => ("));
	});
});

describe("S4-11: the budget alert ledger is a migrated model", () => {
	it("creates it with the runtime DDL's columns, key and index, idempotently and auto-approvably", async () => {
		const sql = await readFile(path.join(ROOT, "prisma/migrations/20261210120000_add_cost_budget_alert_deliveries/migration.sql"), "utf8");
		expect(isAutomaticMigration(sql)).toBe(true);
		expect(sql).toContain('CREATE TABLE IF NOT EXISTS "cost_budget_alert_deliveries"');
		expect(sql).toContain('CONSTRAINT "cost_budget_alert_deliveries_pkey" PRIMARY KEY ("budget_id", "period_start", "user_id")');
		expect(sql).toContain('CREATE INDEX IF NOT EXISTS "cost_budget_alert_deliveries_user_idx" ON "cost_budget_alert_deliveries"("user_id");');
		const schema = text("prisma/schema.prisma");
		expect(schema).toMatch(/model CostBudgetAlertDelivery \{[\s\S]*?periodStart DateTime @map\("period_start"\) @db\.Date[\s\S]*?@@map\("cost_budget_alert_deliveries"\)/);
		// The fallback creates the very same table where the migrations have not run.
		expect(text("src/lib/cost/budget-deliveries.ts")).toContain('CONSTRAINT "cost_budget_alert_deliveries_pkey" PRIMARY KEY ("budget_id", "period_start", "user_id")');
	});
});

describe("S4-12 and S4-13: status cache and the E2E password", () => {
	it("lets a shared cache hold the anonymous status for seconds", () => {
		expect(text("src/app/api/status/route.ts")).toContain('{ maxAge: 15, staleWhileRevalidate: 30, visibility: "public" as const }');
	});

	it("writes no fixed E2E password into package.json", () => {
		const scripts = (JSON.parse(text("package.json")) as { scripts: Record<string, string> }).scripts;
		const e2e = Object.entries(scripts).filter(([, command]) => command.includes("E2E_PASS"));
		expect(e2e.length).toBeGreaterThan(0);
		for (const [, command] of e2e) {
			expect(command).not.toContain("VControlHub-E2E-2026");
			expect(command).toContain('E2E_PASS="${E2E_PASS:-$(node -p');
		}
	});
});
