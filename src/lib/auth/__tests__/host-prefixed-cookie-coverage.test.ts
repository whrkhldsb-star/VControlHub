import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	statBackingObject: vi.fn(),
	streamStorageFile: vi.fn(),
	assertUploadDiskReserve: vi.fn(async () => undefined),
	resolveOutboundAddresses: vi.fn(),
	itsmConnectionFindUnique: vi.fn(),
	itsmEventFindFirst: vi.fn(),
	itsmEventCreate: vi.fn(),
	itsmEventUpdate: vi.fn(),
	teamCount: vi.fn(async () => 0),
	shareLinkFindUnique: vi.fn(),
	userFindUnique: vi.fn(),
	fileEntryFindFirst: vi.fn(async () => null),
	userStorageAccessCount: vi.fn(async () => 0),
}));

vi.mock("@/lib/storage/fs-backend", () => ({
	statBackingObject: mocks.statBackingObject,
}));
vi.mock("@/lib/security/outbound-dns", () => ({
	resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));
vi.mock("@/lib/db", () => ({
	prisma: {
		itsmConnection: { findUnique: mocks.itsmConnectionFindUnique },
		itsmEvent: {
			findFirst: mocks.itsmEventFindFirst,
			create: mocks.itsmEventCreate,
			update: mocks.itsmEventUpdate,
		},
		team: { count: mocks.teamCount },
		shareLink: { findUnique: mocks.shareLinkFindUnique },
		user: { findUnique: mocks.userFindUnique },
		fileEntry: { findFirst: mocks.fileEntryFindFirst },
		userStorageAccess: { count: mocks.userStorageAccessCount },
		$transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
			fn({
				shareLink: { findUnique: mocks.shareLinkFindUnique },
				itsmEvent: { findFirst: mocks.itsmEventFindFirst, update: mocks.itsmEventUpdate },
				$queryRaw: vi.fn(async () => [{ id: "evt_1" }]),
			}),
		),
	},
}));
vi.mock("@/lib/crypto/service", () => ({
	isEncrypted: () => false,
	decrypt: (v: string) => v,
	encrypt: (v: string) => v,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/ticket/service", () => ({
	createTicket: vi.fn(async () => ({ id: "tkt_1" })),
	addTicketComment: vi.fn(),
	updateTicketStatus: vi.fn(),
}));
vi.mock("@/lib/ticket/transaction", () => ({
	lockTicket: vi.fn(),
}));
import {
	expireCookieInStore,
	readPrefixedCookieFromHeader,
	readPrefixedCookieFromStore,
} from "@/lib/auth/cookie-prefix";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";

describe("Opus high whole-project audit fixes (Shards A, B & C)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		__clearDingTalkReplayCacheForTest();
		mocks.teamCount.mockResolvedValue(0);
		mocks.fileEntryFindFirst.mockResolvedValue(null);
		mocks.userStorageAccessCount.mockResolvedValue(0);
	});

	it("P1-B + P2-1: __Host- cookie readers/expirers cover verify-2fa, password action, layout, WS/RDP/SSE routes with Secure deletion", async () => {
		const store = new Map<string, { value: string }>([
			["vcontrolhub_session", { value: "legacy-cookie" }],
			["__Host-vcontrolhub_session", { value: "host-locked-cookie" }],
		]);
		expect(readPrefixedCookieFromStore(store, "vcontrolhub_session")).toBe("host-locked-cookie");
		expect(
			readPrefixedCookieFromHeader(
				"vcontrolhub_session=legacy; __Host-vcontrolhub_session=host-val",
				"vcontrolhub_session",
			),
		).toBe("host-val");

		const setCalls: Array<{ name: string; value: string; options?: Record<string, unknown> }> = [];
		expireCookieInStore(
			{
				set: (name, value, options) => setCalls.push({ name, value, options }),
			},
			"vcontrolhub_pending_2fa",
		);
		expect(setCalls).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "__Host-vcontrolhub_pending_2fa",
					value: "",
					options: expect.objectContaining({ secure: true, path: "/", maxAge: 0 }),
				}),
				expect.objectContaining({
					name: "vcontrolhub_pending_2fa",
					value: "",
					options: expect.objectContaining({ path: "/", maxAge: 0 }),
				}),
			]),
		);

		// Verify all previously missed pages/routes read __Host- prefixed cookies
		for (const relPath of [
			"src/app/login/verify-2fa/page.tsx",
			"src/app/api/account/password/route.ts",
			"src/app/layout.tsx",
			"src/app/api/auth/ws-token/route.ts",
			"src/app/api/auth/rdp-ticket/route.ts",
			"src/app/api/monitoring/stream/route.ts",
			"src/ssh-ws-proxy.ts",
		]) {
			const src = await readFile(path.resolve(relPath), "utf8");
			expect(src, relPath).toMatch(/__Host-|readPrefixedCookieFromStore|hostPrefixedCookieName/);
		}
	});
});
