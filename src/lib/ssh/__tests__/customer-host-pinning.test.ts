/** @vitest-environment node */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	resolveOutboundAddresses: vi.fn(),
	statBackingObject: vi.fn(),
	streamStorageFile: vi.fn(),
	assertUploadDiskReserve: vi.fn(async () => undefined),
	storageNodeFindFirst: vi.fn(),
	userStorageAccessFindMany: vi.fn(),
	fileEntryAggregate: vi.fn(),
	fileEntryFindFirst: vi.fn(),
	serverFindUnique: vi.fn(),
	serverUpdateMany: vi.fn(),
}));

vi.mock("@/lib/security/outbound-dns", () => ({
	resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));
vi.mock("@/lib/storage/fs-backend", () => ({
	statBackingObject: mocks.statBackingObject,
}));
vi.mock("@/lib/storage/file-content", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/storage/file-content")>()),
	streamStorageFile: mocks.streamStorageFile,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/db", () => ({
	prisma: {
		storageNode: { findFirst: mocks.storageNodeFindFirst },
		userStorageAccess: { findMany: mocks.userStorageAccessFindMany },
		fileEntry: { aggregate: mocks.fileEntryAggregate, findFirst: mocks.fileEntryFindFirst },
		server: { findUnique: mocks.serverFindUnique, updateMany: mocks.serverUpdateMany },
	},
}));
import { buildSshParamsFromServer, createVerifiedSshConfig } from "@/lib/ssh/client";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { storageFileNodeSelect } from "@/lib/storage/file-content";
import { STORAGE_SSH_SERVER_SELECT } from "@/lib/storage/ssh-credentials";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";

describe("Deep 4-shard Opus high audit remediation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("S1-P1-2 + S1-P2-3: customer SSH host pinning preserves logical DB host, pins TCP connectHost, and covers all selectors/dialers", async () => {
		mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
		const params = await buildSshParamsFromServer(
			{
				id: "srv_cust",
				teamId: "team_1",
				origin: "CUSTOMER",
				operatingSystem: "LINUX",
				managementMode: "DIRECT",
				host: "vps.customer.example",
				port: 22,
				username: "root",
				connectionType: "PASSWORD",
				sshKeyId: null,
				password: null,
				hostKeySha256: "SHA256:pin123",
			},
			null,
			"team_1",
		);
		// DB identity stays the hostname so assertCurrentCommandEndpoint continues matching
		expect(params.host).toBe("vps.customer.example");
		expect(params.connectHost).toBe("93.184.216.34");
		expect(params.pinCustomerHost).toBe(true);
		// Actual ssh2 dial config connects to the pinned public IP
		expect(createVerifiedSshConfig(params).host).toBe("93.184.216.34");

		// All shared server selectors include `origin: true`
		expect(SSH_CONNECTION_SERVER_SELECT.origin).toBe(true);
		expect(STORAGE_SSH_SERVER_SELECT.origin).toBe(true);
		expect(storageFileNodeSelect.server.select.origin).toBe(true);

		// Storage SFTP credentials mark customer-origin servers for dial-time pinning
		const sftpCreds = resolveStorageSshCredentials({
			teamId: "team_1",
			host: null,
			port: null,
			username: null,
			hostKeySha256: null,
			server: {
				id: "srv_cust",
				teamId: "team_1",
				origin: "CUSTOMER",
				managementMode: "DIRECT",
				operatingSystem: "LINUX",
				host: "vps.customer.example",
				port: 22,
				username: "root",
				connectionType: "PASSWORD",
				password: "plain-test-password",
				sshKey: null,
				hostKeySha256: "SHA256:pin123",
			},
		});
		expect(sftpCreds.pinCustomerHost).toBe(true);

		const wsProxySrc = await readFile(path.resolve("src/ssh-ws-proxy.ts"), "utf8");
		expect(wsProxySrc).toContain("resolvePinnedCustomerSshHost");
		expect(wsProxySrc).toContain("origin: true");
	});
});
