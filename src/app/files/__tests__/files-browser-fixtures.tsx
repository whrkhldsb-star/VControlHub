import React from "react";
import { vi, beforeEach } from "vitest";


const mocks = vi.hoisted(() => ({ push: vi.fn(), createFolder: vi.fn(), enqueue: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/lib/http/api-client", async (original) => {
	const client = await original<typeof import("@/lib/http/api-client")>();
	return { ...client, api: { ...client.api, post: mocks.createFolder } };
});
vi.mock("@/components/storage/storage-upload-provider", () => ({ useStorageUploads: () => ({ enqueue: mocks.enqueue }) }));

vi.mock("@/components/storage/file-upload-dropzone", () => ({
	FileUploadDropzone: (props: { initialNodeId?: string; onUploadComplete?: () => void; pendingFiles?: File[] }) =>
		React.createElement("button", {
			type: "button",
			onClick: () => props.onUploadComplete?.(),
			"data-initial-node-id": props.initialNodeId ?? "",
			"data-pending-files": (props.pendingFiles ?? []).map((file) => file.name).join(","),
		}, "模拟上传完成"),
}));

vi.mock("../recent-downloads-panel", () => ({
	RecentDownloadsPanel: () => React.createElement("button", { type: "button" }, "打开最近下载"),
}));

// The task list asks on mount which file operations are running (S3-2): its own suite covers that, and here
// it would take the answers queued for the listing.
vi.mock("../file-operation-controls", async (importOriginal) => ({
	...await importOriginal<typeof import("../file-operation-controls")>(),
	FileOperationTasks: ({ trigger }: { trigger: (state: { active: number; open: () => void }) => React.ReactNode }) => trigger({ active: 0, open: () => undefined }),
}));

vi.mock("../file-list-client", () => ({
	FileListClient: (props: { files: Array<{ name: string }> }) =>
		React.createElement("div", { "data-testid": "file-list" }, props.files.map((file) => React.createElement("span", { key: file.name }, file.name))),
}));

const file = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
	id,
	name,
	entryType: "FILE",
	mimeType: "image/jpeg",
	relativePath: `photos/${name}`,
	sizeLabel: "10 KB",
	previewable: true,
	directAccessMode: "managed-download",
	directAccessHref: `/api/storage/local?path=photos%2F${name}`,
	directAccessDescription: "受控下载",
	storageNodeId: "node_1",
	storageNodeName: "本机存储",
	storageNodeDriver: "LOCAL",
	updatedAt: "2026-05-04T00:00:00.000Z",
	...extra,
});

const baseData = {
	currentPath: "photos",
	nodeIdFilter: "node_1",
	folders: [],
	files: [file("file_1", "before.jpg")],
	tree: {
		name: "root",
		path: "",
		children: [{
			name: "photos", path: "photos", fileCount: 1, folderCount: 1, sourceKeys: [], sourceValues: [],
			children: [{ name: "raw", path: "photos/raw", fileCount: 2, folderCount: 0, sourceKeys: [], sourceValues: [], children: [] }],
		}],
	},
	stats: {
		totalNodes: 1, defaultNodeName: "本机存储", localNodeCount: 1, sftpNodeCount: 0, totalEntries: 1,
		previewableEntries: 1, deletedEntries: 3, remoteDirectoryCount: 0, totalItems: 1,
	},
	sourceSummary: ["本机存储"],
	searchQuery: "",
	searchScope: "current" as const,
	permissions: { canEditLocalFiles: true, canDelete: true, canManageNodes: true },
	nodes: [{ id: "node_1", name: "本机存储", driver: "LOCAL", healthStatus: "HEALTHY" }],
};

const twoNodes = [
	{ id: "node_1", name: "本机存储", driver: "LOCAL", teamName: "平台自用" },
	{ id: "node_sftp_1", name: "香港 VPS", driver: "SFTP", teamName: "Acme" },
];

function respondWith(data: Record<string, unknown>) {
	return { ok: true, json: async () => data } as Response;
}

beforeEach(() => {
	mocks.push.mockReset();
	mocks.createFolder.mockReset();
	mocks.enqueue.mockReset();
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respondWith({ ...baseData, files: [file("file_2", "after.jpg")] })));
});

export {
	mocks,
	file,
	baseData,
	twoNodes,
	respondWith,
};
