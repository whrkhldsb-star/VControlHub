import { describe, expect, it } from "vitest";
import { appendDownloadFlag, buildNodeDownloadHref, buildSearchHref } from "../file-links";

describe("file links", () => {
  it("builds file browser search URLs from path and filters", () => {
    expect(buildSearchHref("photos", { nodeId: "node_1", q: "cat" })).toBe("/files?path=photos&nodeId=node_1&q=cat");
    expect(buildSearchHref("", { nodeId: "" })).toBe("/files");
  });

  it("adds download flags without losing existing query strings", () => {
    expect(appendDownloadFlag("/api/storage/local?path=a")).toBe("/api/storage/local?path=a&download=1");
    expect(appendDownloadFlag("/api/storage/local")).toBe("/api/storage/local?download=1");
  });

  it("builds the download of each kind of node", () => {
    expect(buildNodeDownloadHref("SFTP", "n1", "a/b.zip")).toBe("/api/storage/sftp-download?nodeId=n1&path=a%2Fb.zip");
    expect(buildNodeDownloadHref("WEBDAV", "n1", "a/b.zip")).toBe("/api/storage/webdav-download?nodeId=n1&path=a%2Fb.zip");
    expect(buildNodeDownloadHref("AGENT", "n1", "a/b.zip")).toBe("/api/storage/webdav-download?nodeId=n1&path=a%2Fb.zip");
    expect(buildNodeDownloadHref("LOCAL", "n1", "a/b.zip")).toBe("/api/storage/local?path=a%2Fb.zip&nodeId=n1");
  });
});
