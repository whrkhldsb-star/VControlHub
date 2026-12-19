import { describe, expect, it } from "vitest";

import {
	appendDownloadFlag,
	buildDirectDownloadHref,
	buildDownloadHref,
	buildForcedDownloadHref,
	buildProxyDownloadHref,
	buildSearchHref,
	getPreviewHref,
	getThumbnailUrl,
	toStorageEntry,
	type FileProp,
} from "../file-entry-utils";

const baseFile: FileProp = {
	id: "file_1",
	name: "report.pdf",
	entryType: "FILE",
	mimeType: "application/pdf",
	relativePath: "docs/report.pdf",
	sizeLabel: "10 KB",
	previewable: true,
	directAccessMode: "managed-download",
	directAccessHref: "/api/storage/local?path=docs%2Freport.pdf",
	directAccessDescription: "受控下载",
	storageNodeId: "node_local",
	storageNodeName: "本机存储",
	storageNodeDriver: "LOCAL",
	updatedAt: "2026-05-04T00:00:00.000Z",
};

describe("file-entry-utils", () => {
	it("always proxies WebDAV and rejects unknown drivers rather than using LOCAL", () => {
		const entry = toStorageEntry({ ...baseFile, storageNodeDriver: "WEBDAV", directAccessMode: "direct-url", directAccessHref: "https://cloud.example/private" });
		expect(buildDownloadHref(entry)).toBe("/api/storage/webdav-download?nodeId=node_local&path=docs%2Freport.pdf");
		expect(buildDirectDownloadHref(entry)).toBeNull();
		expect(() => buildProxyDownloadHref(toStorageEntry({ ...baseFile, storageNodeDriver: "UNKNOWN" }))).toThrow("Unsupported storage driver");
	});
	it("builds file browser search URLs from path and filters", () => {
		expect(buildSearchHref("photos", { nodeId: "node_1", q: "cat" })).toBe("/files?path=photos&nodeId=node_1&q=cat");
		expect(buildSearchHref("", { nodeId: "" })).toBe("/files");
	});

	it("maps serialised file props to storage entries", () => {
		expect(toStorageEntry(baseFile)).toMatchObject({
			id: "file_1",
			directAccess: { mode: "managed-download", href: "/api/storage/local?path=docs%2Freport.pdf" },
			storageNode: { id: "node_local", driver: "LOCAL" },
		});
	});

	it("builds proxy and direct download URLs by storage driver", () => {
		const localEntry = toStorageEntry(baseFile);
		expect(buildProxyDownloadHref(localEntry)).toBe("/api/storage/local?path=docs%2Freport.pdf&nodeId=node_local");
		expect(buildDirectDownloadHref(localEntry)).toBeNull();

		const sftpEntry = toStorageEntry({
			...baseFile,
			storageNodeId: "node_sftp",
			storageNodeDriver: "SFTP",
			directAccessMode: "direct-url",
			directAccessHref: "https://cdn.example.com/report.pdf",
		});
		expect(buildProxyDownloadHref(sftpEntry)).toBe("/api/storage/sftp-download?nodeId=node_sftp&path=docs%2Freport.pdf");
		expect(buildDirectDownloadHref(sftpEntry)).toBe("https://cdn.example.com/report.pdf");
	});

	it("adds download flags without losing existing query strings", () => {
		expect(appendDownloadFlag("/api/storage/local?path=a")).toBe("/api/storage/local?path=a&download=1");
		expect(appendDownloadFlag("/api/storage/local")).toBe("/api/storage/local?download=1");
	});

	it("forces file-manager downloads through attachment-capable managed routes", () => {
		const directEntry = toStorageEntry({
			...baseFile,
			storageNodeId: "node_sftp",
			storageNodeDriver: "SFTP",
			directAccessMode: "direct-url",
			directAccessHref: "/api/storage/direct-access?nodeId=node_sftp&path=docs%2Freport.pdf",
		});

		expect(buildDownloadHref(directEntry)).toContain("/api/storage/direct-access");
		expect(buildForcedDownloadHref(directEntry)).toBe(
			"/api/storage/sftp-download?nodeId=node_sftp&path=docs%2Freport.pdf&download=1",
		);
	});

	it.each([
		["index.tsx", "application/typescript"], ["schema.sql", "application/sql"],
		["settings.tsv", "text/tab-separated-values"], ["backup.rar", "application/vnd.rar"],
		["sshd_config", "text/plain"], ["my.cnf", "text/plain"], ["plan.doc", "application/msword"],
	])("opens an older generic index entry for %s in the right viewer", (name, type) => {
		const entry = toStorageEntry({ ...baseFile, name, mimeType: "application/octet-stream; charset=binary" });
		const url = new URL(getPreviewHref(entry), "https://local.test");
		expect(url.pathname).toBe("/files/preview");
		expect(url.searchParams.get("type")).toBe(type);
	});

	it("uses managed download links for previews and thumbnails when available", () => {
		const entry = toStorageEntry(baseFile);
		expect(getPreviewHref(entry)).toContain("/files/preview?");
		expect(getPreviewHref(entry)).toContain("href=%2Fapi%2Fstorage%2Flocal%3Fpath%3Ddocs%252Freport.pdf");

		const imageEntry = toStorageEntry({
			...baseFile,
			name: "photo.jpg",
			mimeType: "image/jpeg",
			directAccessHref: "/api/storage/local?path=photo.jpg",
			relativePath: "photo.jpg",
		});
		// The grid asks the server for a small JPEG, never the original image.
		// The modification time versions the URL, so an edited image is not served stale.
		expect(getThumbnailUrl(imageEntry)).toBe("/api/files/file_1/thumbnail?v=2026-05-04T00%3A00%3A00.000Z");
		expect(getThumbnailUrl({ ...imageEntry, updatedAt: undefined })).toBe("/api/files/file_1/thumbnail");
		expect(getThumbnailUrl(entry)).toBeNull();
		expect(getThumbnailUrl({ ...imageEntry, storageNode: { ...imageEntry.storageNode, driver: "WEBDAV" } })).toBeNull();
	});

	it("uses managed same-origin routes for previews and thumbnails even when downloads are direct", () => {
		const entry = toStorageEntry({
			...baseFile,
			storageNodeId: "node_sftp",
			storageNodeDriver: "SFTP",
			directAccessMode: "direct-url",
			directAccessHref: "https://cdn.example.com/report.pdf",
		});

		expect(buildDirectDownloadHref(entry)).toBe("https://cdn.example.com/report.pdf");
		expect(getPreviewHref(entry)).toContain("/files/preview?");
		expect(getPreviewHref(entry)).toContain(
			"href=%2Fapi%2Fstorage%2Fsftp-download%3FnodeId%3Dnode_sftp%26path%3Ddocs%252Freport.pdf",
		);

		const imageEntry = toStorageEntry({
			...baseFile,
			name: "photo.jpg",
			mimeType: "image/jpeg",
			storageNodeId: "node_sftp",
			storageNodeDriver: "SFTP",
			directAccessMode: "direct-url",
			directAccessHref: "https://cdn.example.com/photo.jpg",
			relativePath: "photo.jpg",
		});
		expect(getThumbnailUrl(imageEntry)).toBe("/api/files/file_1/thumbnail?v=2026-05-04T00%3A00%3A00.000Z");
	});
});
