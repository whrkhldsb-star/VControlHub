/** @vitest-environment node */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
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
vi.mock("@/lib/upload/service", () => ({
	assertUploadDiskReserve: mocks.assertUploadDiskReserve,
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

import type { SessionPayload } from "@/lib/auth/session";
import { rejectPsqlMetaCommands } from "../../../scripts/lib/backup-common.mjs";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { getRateLimitStore } from "@/lib/rate-limit-store";
import {
	buildAgentPowerShell,
	buildAgentPython,
	updateServerAgentHeartbeat,
} from "@/lib/server/agent-service";
import { buildInstallDirectGatewayCommand } from "@/lib/server/direct-gateway";
import { buildWindowsDirectGatewaySource } from "@/lib/server/windows-direct-gateway";
import { buildSshParamsFromServer, createVerifiedSshConfig } from "@/lib/ssh/client";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageFileNodeSelect } from "@/lib/storage/file-content";
import { resolveStorageSshCredentials, STORAGE_SSH_SERVER_SELECT } from "@/lib/storage/ssh-credentials";
import {
	__getWebDavSnapshotMetricsForTest,
	openRepresentation,
	putConditionsPass,
} from "@/lib/webdav/representation";

describe("Deep 4-shard Opus high audit remediation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("S1-P1-1: rejectPsqlMetaCommands blocks COPY comment/CTE spoof, standard_conforming_strings=off, and trailing EOF meta-commands before yielding", async () => {
		const collect = async (chunks: string[]) => {
			const emitted: string[] = [];
			for await (const out of rejectPsqlMetaCommands(chunks.map((c) => Buffer.from(c, "utf8")))) {
				emitted.push(out.toString("utf8"));
			}
			return emitted.join("");
		};

		// Bypass A: crafted COPY line with trailing `-- FROM stdin;` or subquery must NOT enter COPY mode
		await expect(
			collect(["COPY (SELECT 1) TO STDOUT; -- FROM stdin;\n\\! id\n"]),
		).rejects.toThrow(/meta-command/i);
		await expect(
			collect(["COPY (SELECT 1) TO STDOUT; WITH stdin AS (SELECT 1) SELECT * FROM stdin;\n\\! id\n"]),
		).rejects.toThrow(/meta-command/i);

		// Bypass B: standard_conforming_strings = off (SET or set_config) must be refused
		await expect(
			collect(["SET standard_conforming_strings = off;\nSELECT 'a\\'' \\! id;\n"]),
		).rejects.toThrow(/standard_conforming_strings/i);
		await expect(
			collect(["SELECT pg_catalog.set_config('standard_conforming_strings', 'off', false);\n"]),
		).rejects.toThrow(/standard_conforming_strings/i);

		// Ordering bug: an unterminated trailing `\! id` without newline must throw BEFORE being yielded
		const emittedBeforeThrow: string[] = [];
		await expect(
			(async () => {
				for await (const out of rejectPsqlMetaCommands([
					Buffer.from("SELECT 1;\n", "utf8"),
					Buffer.from("\\! whoami", "utf8"),
				])) {
					emittedBeforeThrow.push(out.toString("utf8"));
				}
			})(),
		).rejects.toThrow(/meta-command/i);
		expect(emittedBeforeThrow.join("")).toBe("SELECT 1;\n");

		// Legitimate pg_dump output with standard_conforming_strings=on and real COPY data still passes
		const validDump = [
			"SET standard_conforming_strings = on;\n",
			"SELECT pg_catalog.set_config('standard_conforming_strings', 'on', false);\n",
			"COPY public.users (id, bio) FROM stdin;\n",
			"1\t\\! literal data in copy block\n",
			"\\.\n",
			"-- PostgreSQL database dump complete\n",
		];
		expect(await collect(validDump)).toBe(validDump.join(""));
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

	it("S2-P1-1 + S2-P2-1 + S2-P2-2: installers avoid secrets in argv and harden Linux/Windows direct gateways", async () => {
		const secret = "direct-gateway-secret-must-not-appear-in-argv";
		const cmd = buildInstallDirectGatewayCommand({
			rootPath: "/data/media",
			secret,
			secretFromStdin: true,
			port: 31888,
		});
		expect(cmd).toContain("IFS= read -r DIRECT_SECRET_INPUT");
		expect(cmd).not.toContain(secret);
		expect(cmd).toContain("timeout = 30");
		expect(cmd).toContain("BoundedSemaphore");
		expect(cmd).toContain("503 Service Unavailable");
		expect(cmd).toContain("TasksMax=128");
		expect(cmd).toContain("MemoryMax=512M");

		const serviceDirectSrc = await readFile(path.resolve("src/lib/server/service-direct-gateway.ts"), "utf8");
		expect(serviceDirectSrc).toContain("secretFromStdin: true");
		expect(serviceDirectSrc).toContain("stdin: commandStdin");

		const winGateway = buildWindowsDirectGatewaySource({
			rootPath: "/C:/VControlHub/Files",
			secret: "test-secret",
			publicListen: false,
		});
		expect(winGateway).toContain("CreateRunspacePool");
		expect(winGateway).toContain("$maxWorkers = 16");
		expect(winGateway).toContain("$maxInFlight = 64");
		expect(winGateway).toContain("Send-Plain $context 503 'busy'");
	});

	it("S3-P1-1: storage quota counts soft-deleted recycle-bin files and avoids double-charging restore", async () => {
		mocks.storageNodeFindFirst.mockResolvedValue({ id: "node_1", driver: "LOCAL", basePath: "/data", server: null });
		mocks.userStorageAccessFindMany.mockResolvedValue([
			{
				id: "grant_1",
				userId: "u1",
				storageNodeId: "node_1",
				pathPrefix: "",
				canRead: true,
				canWrite: true,
				canDelete: true,
				quotaBytes: BigInt(100),
				maxFileBytes: BigInt(100),
			},
		]);
		mocks.fileEntryFindFirst.mockResolvedValue(null);
		// 90 bytes already on disk (including soft-deleted recycle-bin rows)
		mocks.fileEntryAggregate.mockResolvedValue({ _sum: { size: BigInt(90) } });

		const session: SessionPayload = {
			userId: "u1",
			username: "u1",
			roles: [],
			permissions: ["storage:read", "storage:write", "storage:delete"],
			currentTeamId: "team_1",
			mustChangePassword: false,
		};

		// New write of 20 bytes exceeds 100-byte quota (90 + 20 > 100)
		const writeDenied = await assertStorageAccess({
			session,
			storageNodeId: "node_1",
			relativePath: "new.bin",
			operation: "write",
			writeBytes: 20,
		});
		expect(writeDenied.allowed).toBe(false);
		// Aggregate query must NOT filter out `isDeleted: true`
		const aggWhere = mocks.fileEntryAggregate.mock.calls[0]?.[0]?.where as Record<string, unknown>;
		expect(aggWhere).not.toHaveProperty("isDeleted");

		// Restoring a 90-byte recycled file under a 100-byte quota succeeds (not double-counted as 90 + 90 = 180)
		const restoreAllowed = await assertStorageAccess({
			session,
			storageNodeId: "node_1",
			relativePath: "recycled.bin",
			operation: "delete",
			writeBytes: BigInt(90),
			largestFileBytes: BigInt(90),
			writeMembers: [{ relativePath: "recycled.bin", size: BigInt(90) }],
		});
		expect(restoreAllowed.allowed).toBe(true);
		await restoreAllowed.releaseQuotaGuard?.();

		// Restoring when quota was shrunk below current usage (110 > 100) is still denied
		mocks.fileEntryAggregate.mockResolvedValueOnce({ _sum: { size: BigInt(110) } });
		const restoreDenied = await assertStorageAccess({
			session,
			storageNodeId: "node_1",
			relativePath: "recycled.bin",
			operation: "delete",
			writeBytes: BigInt(90),
			largestFileBytes: BigInt(90),
			writeMembers: [{ relativePath: "recycled.bin", size: BigInt(90) }],
		});
		expect(restoreDenied.allowed).toBe(false);
	});

	it("S1-P2-1 + S1-P2-2: WebDAV SFTP ETag matches across PROPFIND/HEAD/GET, releases download slot before close, and caps per-team concurrency", async () => {
		const sftpNode = { id: "node_sftp", driver: "SFTP", basePath: "/srv/data", teamId: "team_a" } as never;
		const mtimeMs = 1_700_000_000_000;
		mocks.statBackingObject.mockResolvedValueOnce({ size: 5, lastModifiedMs: mtimeMs, isDirectory: false });
		const meta = await openRepresentation(sftpNode, "doc.txt", { metadataOnly: true, actorId: "u1", teamId: "team_a" });

		mocks.streamStorageFile.mockResolvedValueOnce({
			size: 5,
			lastModifiedMs: mtimeMs,
			stream: Readable.from([Buffer.from("hello")]),
			close: () => undefined,
		});
		const full = await openRepresentation(sftpNode, "doc.txt", { actorId: "u1", teamId: "team_a" });
		try {
			expect(meta.etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
			expect(full.etag).toBe(meta.etag);
			expect(putConditionsPass(new Headers({ "if-match": meta.etag }), true, full.etag)).toBe(false);
			expect(putConditionsPass(new Headers({ "if-match": "*" }), true, full.etag)).toBe(true);
			expect(putConditionsPass(new Headers({ "if-none-match": meta.etag }), true, full.etag)).toBe(false);
			// Download concurrency slot was already released when the temp file finished downloading,
			// while reservedSnapshotBytes stays tracked until close() unlinks the temp file.
			const metricsWhileOpen = __getWebDavSnapshotMetricsForTest();
			expect(metricsWhileOpen.activeSnapshots).toBe(0);
			expect(metricsWhileOpen.reservedSnapshotBytes).toBe(5);
		} finally {
			await full.close();
			await meta.close();
		}
		expect(__getWebDavSnapshotMetricsForTest().reservedSnapshotBytes).toBe(0);

		// Per-team cap (3 concurrent downloads across distinct users in the same team)
		const gates: Array<() => void> = [];
		let notifyThree!: () => void;
		const threeEntered = new Promise<void>((resolve) => { notifyThree = resolve; });
		mocks.streamStorageFile.mockImplementation(async () => {
			await new Promise<void>((resolve) => {
				gates.push(resolve);
				if (gates.length === 3) notifyThree();
			});
			return { size: 4, lastModifiedMs: mtimeMs, stream: Readable.from([Buffer.from("data")]), close: () => undefined };
		});
		const d1 = openRepresentation(sftpNode, "1.bin", { actorId: "u1", teamId: "team_a" });
		const d2 = openRepresentation(sftpNode, "2.bin", { actorId: "u2", teamId: "team_a" });
		const d3 = openRepresentation(sftpNode, "3.bin", { actorId: "u3", teamId: "team_a" });
		await threeEntered;
		await expect(openRepresentation(sftpNode, "4.bin", { actorId: "u4", teamId: "team_a" })).rejects.toMatchObject({ status: 429 });
		for (const release of gates) release();
		for (const rep of await Promise.all([d1, d2, d3])) await rep.close();
	});

	it("S1-P2-4: Windows risk classifier blocks abbreviated -Wait/-ComputerName, forward-slash UNC, and :: while keeping safe pwsh -c read-only", () => {
		for (const dangerous of [
			"Get-Content C:\\logs\\app.log -w",
			"Get-Content C:\\logs\\app.log -wa",
			"Get-Process -cn remote-host",
			"Get-Service -c remote-host",
			"Get-Service -Comp remote-host",
			"Get-Service -ServerName remote-host",
			"Get-Content //attacker/share/secret.txt",
			"Get-Content \"//attacker/share/secret.txt\"",
			"Get-Date [System.IO.File]::ReadAllText('C:\\secret')",
		]) {
			expect(["high", "critical"], dangerous).toContain(classifyCommandRisk(dangerous, "WINDOWS").level);
		}
		expect(classifyCommandRisk("powershell -NoProfile -c Get-Process", "WINDOWS").level).toBe("low");
		expect(classifyCommandRisk("Get-Service", "WINDOWS").level).toBe("low");
	});

	it("S1-P2-5: RateLimitStore.claimReplayNonce rejects duplicate nonces and ITSM DingTalk uses it", async () => {
		const store = getRateLimitStore();
		const key = `test-dingtalk-nonce-${Date.now()}`;
		expect(await store.claimReplayNonce(key, 60_000)).toBe(true);
		expect(await store.claimReplayNonce(key, 60_000)).toBe(false);

		const inboundSrc = await readFile(path.resolve("src/lib/itsm/service-inbound.ts"), "utf8");
		expect(inboundSrc).toContain("claimReplayNonce");
	});

	it("S2-P2-3 + S2-P2-4: agents retry 403 (exit only on 401) and heartbeat preserves stored capabilities", async () => {
		const py = buildAgentPython("https://hub.example.com", "vca_1_secret");
		expect(py).toContain("if exc.status == 401:");
		expect(py).toContain("if status == 401:");
		expect(py).not.toContain("in (401,403)");
		expect(py).toContain('"capabilities":CAPABILITIES,"heartbeatJobId":job["id"]');

		const ps = buildAgentPowerShell("https://hub.example.com", "vca_1_secret");
		expect(ps).toContain("$script:LastStatus -eq 401");
		expect(ps).not.toContain("-in 401,403");
		expect(ps).toContain("capabilities = @('metrics', 'command'); heartbeatJobId = [string]$Job.id");

		// Omitting capabilities in a job heartbeat keeps the server's existing Windows capability list
		mocks.serverFindUnique.mockResolvedValueOnce({
			agentLastSeenAt: new Date(0),
			agentVersion: "1.5.0",
			agentCapabilities: ["metrics", "command"],
			agentLastError: null,
		});
		mocks.serverUpdateMany.mockResolvedValueOnce({ count: 1 });
		await updateServerAgentHeartbeat({
			serverId: "srv_win",
			agentTokenHash: "hash_1",
			version: "1.5.0",
		});
		expect(mocks.serverUpdateMany.mock.calls[0]?.[0]?.data?.agentCapabilities).toEqual(["metrics", "command"]);
	});

	it("S3-P2-1 + S3-P2-2 + S4-P2-1/2/3: single-connection write locks, terminal tick job metadata, and resilient PWA SW/offline page", async () => {
		const webdavHandler = await readFile(path.resolve("src/lib/webdav/handler.ts"), "utf8");
		expect(webdavHandler).toContain("await lockStorageWriteAccess(");

		const resumableUpload = await readFile(path.resolve("src/lib/storage/resumable-upload.ts"), "utf8");
		expect(resumableUpload).toContain("await lockStorageWriteAccess(");
		expect(resumableUpload).not.toContain("lockStorageFileOverwrite");

		const backupWorker = await readFile(path.resolve("src/lib/backup/vps-backup-schedule-worker.ts"), "utf8");
		expect(backupWorker).toContain("attempts: 1");
		expect(backupWorker).toContain("maxAttempts: 1");
		expect(backupWorker).toContain("startedAt: now");
		expect(backupWorker).toContain("completeJob(tickJob.id, WORKER_ID, { dispatched }, 1)");

		const sw = await readFile(path.resolve("public/sw.js"), "utf8");
		expect(sw).toContain("key !== SHELL_CACHE");
		expect(sw).toContain("MAX_RUNTIME_ENTRIES");

		const offlinePage = await readFile(path.resolve("src/app/offline/page.tsx"), "utf8");
		expect(offlinePage).toContain('href=""');
		expect(offlinePage).toContain('data-variant="primary"');
	});
});
