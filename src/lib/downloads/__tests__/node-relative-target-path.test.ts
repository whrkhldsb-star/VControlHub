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
import { getDownloadTargetRelativePath, resolveDownloadTargetPath } from "@/lib/downloads/target-path";
import { ValidationError } from "@/lib/errors";
import * as downloadsPageCopy from "@/lib/i18n/dictionaries/downloads-page";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-5: a subfolder as download target without storage:manage-node", () => {
  it("takes the path from the node's root when the caller only ever sees paths inside the node", () => {
    // The page shows such a user "/movies" for a task; sent back, it was refused as outside /data/downloads.
    expect(() => resolveDownloadTargetPath("/data/downloads", "/movies")).toThrow(ValidationError);
    expect(resolveDownloadTargetPath("/data/downloads", "/movies", { nodeRelative: true })).toBe("/data/downloads/movies");
    expect(resolveDownloadTargetPath("/data/downloads", "movies/2026", { nodeRelative: true })).toBe("/data/downloads/movies/2026");
    expect(resolveDownloadTargetPath("/data/downloads", "///movies//2026/", { nodeRelative: true })).toBe("/data/downloads/movies/2026");
    // The root itself, however it is written.
    for (const root of ["", "/", "  ", "///"]) expect(resolveDownloadTargetPath("/data/downloads", root, { nodeRelative: true })).toBe("/data/downloads");
    // A node that is the whole disk.
    expect(resolveDownloadTargetPath("/", "/movies", { nodeRelative: true })).toBe("/movies");
    // What the task then stores, and shows again, is the same node-relative folder: a retry sends it back.
    const resolved = resolveDownloadTargetPath("/data/downloads", "/movies", { nodeRelative: true });
    expect(`/${getDownloadTargetRelativePath("/data/downloads", resolved)}`).toBe("/movies");
  });

  it("still refuses to leave the node", () => {
    for (const escape of ["../etc", "/movies/../../etc", "movies/../../../etc/passwd", "/..", "a/../.."]) {
      expect(() => resolveDownloadTargetPath("/data/downloads", escape, { nodeRelative: true }), escape).toThrow(ValidationError);
    }
  });

  it("keeps absolute paths for those who see where the node lies", () => {
    expect(resolveDownloadTargetPath("/data/downloads", "/data/downloads/movies")).toBe("/data/downloads/movies");
    expect(resolveDownloadTargetPath("/data/downloads", "movies")).toBe("/data/downloads/movies");
    expect(() => resolveDownloadTargetPath("/data/downloads", "/etc")).toThrow(ValidationError);
  });

  it("decides by the caller's permission when creating a download, and says on the form how the path is read", () => {
    expect(source("src/lib/downloads/create.ts")).toContain('{ nodeRelative: !sessionHasPermission(session, "storage:manage-node") }');
    expect(source("src/lib/downloads/destinations.ts")).toContain("nodeRelativePaths: !viewConnection");
    expect(source("src/app/downloads/create-download-form.tsx")).toContain('t("downloadsPage.form.savePathRelativeHint")');
    expect(downloadsPageCopy.zh["downloadsPage.form.savePathRelativeHint"]).toContain("/movies");
    expect(downloadsPageCopy.en["downloadsPage.form.savePathRelativeHint"]).toContain("/movies");
  });
});
