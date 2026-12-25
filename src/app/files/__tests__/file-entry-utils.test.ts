import { describe, expect, it } from "vitest";

import {
  appendDownloadFlag,
  buildDirectDownloadHref,
  buildForcedDownloadHref,
  buildProxyDownloadHref,
  buildSearchHref,
  getPreviewHref,
  getThumbnailUrl,
  toStorageEntry,
  type FileProp,
} from "../file-entry-utils";
import { buildDirectAccessStrategy } from "@/lib/storage/service-direct-access";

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
    const entry = toStorageEntry({ ...baseFile, storageNodeDriver: "WEBDAV", directAccessMode: "direct-url", directAccessHref: "/api/storage/direct-access?nodeId=node_local&path=docs%2Freport.pdf" });
    expect(buildForcedDownloadHref(entry)).toBe("/api/storage/webdav-download?nodeId=node_local&path=docs%2Freport.pdf&download=1");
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

  it("builds the relay URL by storage driver and offers no direct link on a relay-only node", () => {
    const localEntry = toStorageEntry(baseFile);
    expect(buildProxyDownloadHref(localEntry)).toBe("/api/storage/local?path=docs%2Freport.pdf&nodeId=node_local");
    expect(buildDirectDownloadHref(localEntry)).toBeNull();
    expect(buildForcedDownloadHref(localEntry)).toBe("/api/storage/local?path=docs%2Freport.pdf&nodeId=node_local&download=1");

    const relayOnly = toStorageEntry({
      ...baseFile,
      storageNodeId: "node_sftp",
      storageNodeDriver: "SFTP",
      directAccessHref: "/api/storage/sftp-download?nodeId=node_sftp&path=docs%2Freport.pdf",
    });
    expect(buildDirectDownloadHref(relayOnly)).toBeNull();
    expect(buildForcedDownloadHref(relayOnly)).toBe("/api/storage/sftp-download?nodeId=node_sftp&path=docs%2Freport.pdf&download=1");
  });

  it("adds download flags without losing existing query strings", () => {
    expect(appendDownloadFlag("/api/storage/local?path=a")).toBe("/api/storage/local?path=a&download=1");
    expect(appendDownloadFlag("/api/storage/local")).toBe("/api/storage/local?download=1");
  });

  it("sends the download of a file on a direct-access node to the hub's issuing route", () => {
    const directEntry = toStorageEntry({
      ...baseFile,
      name: "季度 report #1.pdf",
      relativePath: "docs/季度 report #1.pdf",
      storageNodeId: "node_sftp",
      storageNodeDriver: "SFTP",
      directAccessMode: "direct-url",
      directAccessHref: "/api/storage/direct-access?nodeId=node_sftp&path=docs%2F%E5%AD%A3%E5%BA%A6+report+%231.pdf",
    });

    expect(buildForcedDownloadHref(directEntry)).toBe(
      "/api/storage/direct-access?nodeId=node_sftp&path=docs%2F%E5%AD%A3%E5%BA%A6+report+%231.pdf&download=1",
    );
  });

  it.each([
    ["DIRECT", "/api/storage/direct-access?nodeId=node_sftp&path=docs%2Freport.pdf&download=1"],
    ["AUTO", "/api/storage/direct-access?nodeId=node_sftp&path=docs%2Freport.pdf&download=1"],
    ["PROXY", "/api/storage/sftp-download?nodeId=node_sftp&path=docs%2Freport.pdf&download=1"],
  ] as const)("follows the mark the listing puts on a file of a %s node", (directAccessMode, expected) => {
    const marked = buildDirectAccessStrategy({
      driver: "SFTP", nodeId: "node_sftp", relativePath: "docs/report.pdf", directAccessMode, publicBaseUrl: "https://cdn.example.com/media",
    });
    const entry = toStorageEntry({ ...baseFile, storageNodeId: "node_sftp", storageNodeDriver: "SFTP", directAccessMode: marked.mode, directAccessHref: marked.href });

    expect(buildForcedDownloadHref(entry)).toBe(expected);
  });

  it("rebuilds the issuing link from the entry instead of following what the listing sent", () => {
    const entry = toStorageEntry({
      ...baseFile,
      storageNodeId: "node_sftp",
      storageNodeDriver: "SFTP",
      directAccessMode: "direct-url",
      directAccessHref: "/api/storage/direct-access?nodeId=node_other&path=secret.txt&next=https%3A%2F%2Fevil.example",
    });

    expect(buildForcedDownloadHref(entry)).toBe("/api/storage/direct-access?nodeId=node_sftp&path=docs%2Freport.pdf&download=1");
  });

  it.each([
    "https://cdn.example.com/report.pdf?signature=abc",
    "http://cdn.example.com/report.pdf",
    "//cdn.example.com/api/storage/direct-access?nodeId=node_sftp&path=docs%2Freport.pdf",
    "/api/storage/direct-access-legacy?nodeId=node_sftp&path=docs%2Freport.pdf",
    "https://hub.example.com/api/storage/direct-access?nodeId=node_sftp&path=docs%2Freport.pdf",
    "javascript:alert(1)",
    "",
  ])("relays the download when the entry carries %j instead of the issuing route", (directAccessHref) => {
    const entry = toStorageEntry({
      ...baseFile,
      storageNodeId: "node_sftp",
      storageNodeDriver: "SFTP",
      directAccessMode: "direct-url",
      directAccessHref,
    });

    expect(buildDirectDownloadHref(entry)).toBeNull();
    expect(buildForcedDownloadHref(entry)).toBe("/api/storage/sftp-download?nodeId=node_sftp&path=docs%2Freport.pdf&download=1");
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

  it.each([
    "/api/storage/direct-access?nodeId=node_sftp&path=docs%2Freport.pdf",
    "https://cdn.example.com/report.pdf",
  ])("keeps previews, thumbnails and files without a viewer on the relay when the entry carries %s", (directAccessHref) => {
    const direct = { ...baseFile, storageNodeId: "node_sftp", storageNodeDriver: "SFTP", directAccessMode: "direct-url", directAccessHref };
    const entry = toStorageEntry(direct);

    expect(getPreviewHref(entry)).toContain("/files/preview?");
    expect(getPreviewHref(entry)).toContain(
      "href=%2Fapi%2Fstorage%2Fsftp-download%3FnodeId%3Dnode_sftp%26path%3Ddocs%252Freport.pdf",
    );
    expect(getPreviewHref(entry)).not.toContain("direct-access");
    expect(getPreviewHref(entry)).not.toContain("cdn.example.com");

    // A type no viewer opens is read through the relay too.
    const binary = toStorageEntry({ ...direct, name: "dump.bin", mimeType: "application/octet-stream", relativePath: "docs/dump.bin" });
    expect(getPreviewHref(binary)).toBe("/api/storage/sftp-download?nodeId=node_sftp&path=docs%2Fdump.bin");

    const imageEntry = toStorageEntry({ ...direct, name: "photo.jpg", mimeType: "image/jpeg", relativePath: "photo.jpg" });
    expect(getThumbnailUrl(imageEntry)).toBe("/api/files/file_1/thumbnail?v=2026-05-04T00%3A00%3A00.000Z");
  });
});
