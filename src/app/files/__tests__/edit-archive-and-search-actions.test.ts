import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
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

const { entryEditable, getPreviewHref } = await import("@/app/files/file-entry-utils");
const { defaultArchiveName, getSelectionSummary, isValidArchiveName } = await import("@/app/files/file-list-model");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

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

describe("S3-8: Enter on an emptied box leaves the search on the search page too", () => {
	it("resets the content results and keeps Enter working on an emptied box", () => {
		const search = text("src/app/files/unified-file-search.tsx");
		expect(search).toMatch(/if \(!query\) \{\s+content\.reset\(\);\s+return;\s+\}/);
		expect(search).toContain("disabled={(!searchInput.trim() && !content.state.lastQuery) || content.state.loading}");
	});
});
