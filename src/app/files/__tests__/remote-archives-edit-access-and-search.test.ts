/**
 * Fable UX audit, Wave 3B: storage, files, downloads, shares, sync, WebDAV and the file Agent.
 *
 * Each block names the finding it pins. The code under test runs for real; only what it reaches outside the
 * process (the database, the lock connection, the network) is stood in for. The same findings are also pinned
 * where their code lives: recycle-bin.test.ts, operation-job.test.ts, move-file-action.test.ts,
 * files-browser-spa.test.tsx, the share route tests and storage/actions.test.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { getPreviewHref, isRemoteArchive, buildNodeDownloadHref, type StorageEntry } from "@/app/files/file-entry-utils";
import { archiveListQuerySchema } from "@/lib/files/schema";
import * as archivePreviewCopy from "@/lib/i18n/dictionaries/archive-preview";
import * as storageHardeningCopy from "@/lib/i18n/dictionaries/storage-hardening-api";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-4: an archive on a remote node is downloaded, not opened into an error", () => {
  const entry = (driver: string, mimeType: string, extra: Partial<StorageEntry> = {}): StorageEntry => ({
    id: "f1", name: "backup.zip", entryType: "FILE", mimeType, relativePath: "docs/backup.zip", sizeLabel: "1 MB", previewable: true,
    directAccess: { mode: "managed-download", description: "" },
    storageNode: { id: "node-1", name: "node", driver },
    ...extra,
  });

  it("knows which archives cannot be listed", () => {
    expect(isRemoteArchive(entry("LOCAL", "application/zip"))).toBe(false);
    for (const driver of ["SFTP", "WEBDAV", "AGENT"]) expect(isRemoteArchive(entry(driver, "application/zip"))).toBe(true);
    expect(isRemoteArchive(entry("SFTP", "application/x-7z-compressed"))).toBe(true);
    // Other files on a remote node keep their preview.
    expect(isRemoteArchive(entry("SFTP", "text/plain"))).toBe(false);
    expect(isRemoteArchive(entry("SFTP", ""))).toBe(false);
  });

  it("builds the download of each kind of node", () => {
    expect(buildNodeDownloadHref("SFTP", "n1", "a/b.zip")).toBe("/api/storage/sftp-download?nodeId=n1&path=a%2Fb.zip");
    expect(buildNodeDownloadHref("WEBDAV", "n1", "a/b.zip")).toBe("/api/storage/webdav-download?nodeId=n1&path=a%2Fb.zip");
    expect(buildNodeDownloadHref("AGENT", "n1", "a/b.zip")).toBe("/api/storage/webdav-download?nodeId=n1&path=a%2Fb.zip");
    expect(buildNodeDownloadHref("LOCAL", "n1", "a/b.zip")).toBe("/api/storage/local?path=a%2Fb.zip&nodeId=n1");
  });

  it("takes any driver name in the listing request: the route answers by the stored node", () => {
    for (const driver of ["LOCAL", "SFTP", "WEBDAV", "AGENT"]) {
      expect(archiveListQuerySchema.parse({ nodeId: "n1", driver, relativePath: "a.zip" }).driver).toBe(driver);
    }
  });

  it("opens the details (with the download) in the list, and says so on the preview page", () => {
    const list = source("src/app/files/file-list-client.tsx");
    expect(list).toContain("entry.previewable && canRead && !isRemoteArchive(entry) ? getPreviewHref(entry, { canWrite }) : null");
    const panel = source("src/app/files/file-detail-panel.tsx");
    expect(panel).toContain("detailEntry.previewable && canRead && !remoteArchive");
    expect(panel).toContain('t("filesPage.preview.archiveRemoteHint")');
    const preview = source("src/app/files/preview/archive-preview-client.tsx");
    // A remote archive never asks for the listing that cannot be made.
    expect(preview).toContain("if (remote) return;");
    expect(preview).toContain('t("archivePreview.remote.download")');
    expect(preview).toContain("appendDownloadFlag(buildNodeDownloadHref(driver, nodeId, relativePath))");
    const route = source("src/app/api/files/archive-list/route.ts");
    expect(route).toContain("remoteArchive: true");
    for (const key of ["archivePreview.remote.title", "archivePreview.remote.description", "archivePreview.remote.download"]) {
      expect(archivePreviewCopy.zh[key], key).toBeTruthy();
      expect(archivePreviewCopy.en[key], key).toBeTruthy();
    }
    expect(storageHardeningCopy.en["backend.storageHardening.archive.remoteListingUnsupported"]).toContain("Download");
  });
});

describe("Shard 3 polish", () => {
  const text = (extra: Partial<StorageEntry>): StorageEntry => ({
    id: "f1", name: "notes.txt", entryType: "FILE", mimeType: "text/plain", relativePath: "docs/notes.txt", sizeLabel: "1 KB", previewable: true,
    localEditable: true, directAccess: { mode: "managed-download", description: "" }, storageNode: { id: "node-1", name: "node", driver: "LOCAL" },
    ...extra,
  });

  it("opens a text file without the Edit button for someone who may only read it", () => {
    const editable = (entry: StorageEntry) => new URL(getPreviewHref(entry), "https://hub.example").searchParams.get("editable");
    expect(editable(text({ capabilities: { canRead: true, canWrite: true, canDelete: false } }))).toBe("1");
    // Saving would only have been refused.
    expect(editable(text({ capabilities: { canRead: true, canWrite: false, canDelete: false } }))).toBeNull();
    // A listing without per-entry capabilities keeps what it had.
    expect(editable(text({ capabilities: null }))).toBe("1");
    expect(editable(text({ localEditable: false, capabilities: { canRead: true, canWrite: true, canDelete: true } }))).toBeNull();
  });

  it("clears an active search with Enter on an emptied box", () => {
    expect(source("src/app/files/files-browser-spa.tsx")).toContain("if (data.searchQuery || contentSearch.state.lastQuery) clearSearch();");
    // The search form no longer swallows an empty submit.
    expect(source("src/app/files/drive-toolbar.tsx")).not.toContain("if (value.trim()) onSubmit();");
  });
});
