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

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  csrfFetch: vi.fn(),
  getSyncJob: vi.fn(),
  reach: vi.fn(),
  syncUpdateMany: vi.fn(),
}));

vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  acquireAdvisoryLock: mocks.acquire,
}));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrfFetch }));
vi.mock("@/lib/db", () => ({ prisma: { syncJob: { updateMany: mocks.syncUpdateMany } } }));
vi.mock("@/lib/sync/service-crud", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sync/service-crud")>()),
  getSyncJob: mocks.getSyncJob,
  assertExistingSyncJobReach: mocks.reach,
}));

import { getPreviewHref, isRemoteArchive, buildNodeDownloadHref, type StorageEntry } from "@/app/files/file-entry-utils";
import {
  findUploadConflicts,
  resolveUploadConflicts,
  uniqueUploadName,
  uploadTopLevelName,
} from "@/components/storage/file-upload-helpers";
import { StorageUploadQueue } from "@/components/storage/storage-upload-queue";
import { syncResultLabel } from "@/components/storage/sync-result-label";
import { testWebDavEndpoint } from "@/components/storage/webdav-setup-panel";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { getDownloadTargetRelativePath, resolveDownloadTargetPath } from "@/lib/downloads/target-path";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { archiveListQuerySchema } from "@/lib/files/schema";
import { ApiError } from "@/lib/http/api-client-error";
import * as archivePreviewCopy from "@/lib/i18n/dictionaries/archive-preview";
import * as downloadsPageCopy from "@/lib/i18n/dictionaries/downloads-page";
import * as uploadCopy from "@/lib/i18n/dictionaries/file-upload-dropzone";
import * as filesPageCopy from "@/lib/i18n/dictionaries/files-page";
import * as recycleBinCopy from "@/lib/i18n/dictionaries/recycle-bin-section";
import * as sharePageCopy from "@/lib/i18n/dictionaries/share-page";
import * as storageHardeningCopy from "@/lib/i18n/dictionaries/storage-hardening-api";
import * as storagePageCopy from "@/lib/i18n/dictionaries/storage-page";
import { requestedShareRange } from "@/lib/share-link/byte-range";
import { SHARE_DIRECTORY_LIST_LIMIT } from "@/lib/share-link/service";
import {
  buildFileAgentCommands,
  buildFileAgentConfig,
  FILE_AGENT_CONFIG_PATH,
  isAbsoluteAgentRoot,
} from "@/lib/storage/file-agent-setup";
import { lockStorageOperation, STORAGE_OPERATION_JOB_WAIT_MS, STORAGE_OPERATION_WAIT_MS, storageOperationLockIds } from "@/lib/storage/operation-lock";
import { SYNC_CANCELLED_RESULT, SYNC_CANCEL_REQUESTED, SyncCancelledError } from "@/lib/sync/cancel";
import { requestSyncJobCancel } from "@/lib/sync/service-runtime";
import { forwardedScheme, isLocalNetworkHost, resolveWebDavPublicOrigin } from "@/lib/webdav/public-origin";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-2: one long copy no longer blocks every other change on its node", () => {
  it("locks the path of the change exclusively and the folders above it shared", async () => {
    const release = vi.fn(async () => undefined);
    mocks.acquire.mockResolvedValue(release);

    expect(await lockStorageOperation("node", "Docs/Reports/Q1.txt", { sourcePath: "Inbox/Q1.txt", waitMs: 500 })).toBe(release);

    const [namespace, primary, options] = mocks.acquire.mock.calls[0]!;
    expect(namespace).toBe("storage-file-operation");
    // The path, not the node: the lock used to be taken on the node's id.
    expect(primary).toBe("node:docs/reports/q1.txt");
    expect(options.additionalResourceId).toBe("node:inbox/q1.txt");
    expect([...options.sharedResourceIds].sort()).toEqual(["node:", "node:docs", "node:docs/reports", "node:inbox"]);
    expect(options.timeoutMs).toBe(500);

    await lockStorageOperation("node", "docs/new-folder");
    expect(mocks.acquire.mock.calls[1]![2].timeoutMs).toBe(STORAGE_OPERATION_WAIT_MS);
    // A quick change waits a few seconds for its turn; a queued job longer. Neither fails at once any more.
    expect(STORAGE_OPERATION_WAIT_MS).toBeGreaterThanOrEqual(3_000);
    expect(STORAGE_OPERATION_JOB_WAIT_MS).toBeGreaterThan(STORAGE_OPERATION_WAIT_MS);
  });

  it("answers null when the paths are still held after the wait, and passes other failures on", async () => {
    mocks.acquire.mockRejectedValueOnce(new AdvisoryLockBusyError("storage-file-operation", "held", null));
    expect(await lockStorageOperation("node", "docs/a.txt")).toBeNull();
    mocks.acquire.mockRejectedValueOnce(new Error("connection refused"));
    await expect(lockStorageOperation("node", "docs/a.txt")).rejects.toThrow("connection refused");
  });

  it("makes two operations wait for each other only when their paths overlap", () => {
    // What PostgreSQL decides with these ids: an exclusive id meets the same id of the other operation.
    const ids = (target: string, from?: string) => {
      const locks = storageOperationLockIds("node", target, from);
      const exclusive = new Set([locks.resourceId, ...(locks.additionalResourceId ? [locks.additionalResourceId] : [])]);
      return { exclusive, all: new Set([...exclusive, ...locks.sharedResourceIds]) };
    };
    const conflict = (a: ReturnType<typeof ids>, b: ReturnType<typeof ids>) =>
      [...a.exclusive].some((id) => b.all.has(id)) || [...b.exclusive].some((id) => a.all.has(id));

    const longCopy = ids("backups/2026/archive", "media/films");
    // A rename, a new folder, a delete elsewhere on the node: these used to fail as "busy" for as long as the copy ran.
    expect(conflict(longCopy, ids("docs/report-final.txt", "docs/report.txt"))).toBe(false);
    expect(conflict(longCopy, ids("docs/new-folder"))).toBe(false);
    expect(conflict(longCopy, ids("media/music/old.mp3"))).toBe(false);
    expect(conflict(longCopy, ids("backups/2026/other"))).toBe(false);
    // What the copy reads or writes, anything inside it, and the folders leading to it stay as they are.
    expect(conflict(longCopy, ids("media/films/a.mkv"))).toBe(true);
    expect(conflict(longCopy, ids("media/films"))).toBe(true);
    expect(conflict(longCopy, ids("media-old", "media"))).toBe(true);
    expect(conflict(longCopy, ids("backups/2026/archive/part1"))).toBe(true);
    expect(conflict(longCopy, ids("backups/2026"))).toBe(true);
    // Windows paths differ only in case: the same lock.
    expect(conflict(ids("Docs/A.txt"), ids("docs/a.TXT"))).toBe(true);
    // An operation on the root still excludes every other one.
    expect(conflict(ids(""), ids("docs/a.txt"))).toBe(true);
  });

  it("leaves no file operation on the lock of the whole node", () => {
    for (const file of [
      "src/lib/files/copy-operation.ts",
      "src/lib/files/delete-operation.ts",
      "src/app/storage/actions-directories.ts",
      "src/app/storage/actions-file-entries.ts",
      "src/lib/storage/mutation-lock.ts",
    ]) {
      const text = source(file);
      expect(text, file).not.toContain('tryAcquireAdvisoryLock("storage-file-operation"');
      expect(text, file).not.toContain('getLockKeys("storage-file-operation", nodeId)');
      expect(text, file).toMatch(/lockStorageOperation|storageOperationLockIds|lockStorageWriteAccess|lockStorageMove/);
    }
    // The single-connection path (rename, move, SFTP delete) takes the same subtree ids and waits for them.
    const mutationLock = source("src/lib/storage/mutation-lock.ts");
    expect(mutationLock).toContain("storageOperationLockIds(nodeId, destination, effectiveSource)");
    expect(mutationLock).toContain("pg_advisory_xact_lock_shared");
    expect(mutationLock).not.toContain("pg_try_advisory_xact_lock");
  });
});

describe("S3-P2-3: an upload of a name that exists asks before it replaces", () => {
  const existing = new Set(["report.pdf", "photos", "notes.txt", "report (1).pdf"]);

  it("finds the names the folder already holds, a dropped folder by its own name", () => {
    expect(uploadTopLevelName("photos/2026/a.jpg")).toBe("photos");
    expect(uploadTopLevelName("a.jpg")).toBe("a.jpg");
    expect(findUploadConflicts(["new.txt", "report.pdf", "photos/a.jpg", "photos/b.jpg", "other/report.pdf"], existing)).toEqual(["report.pdf", "photos"]);
    expect(findUploadConflicts(["new.txt"], existing)).toEqual([]);
  });

  it("gives kept-both uploads the first free name, with the extension where it was", () => {
    expect(uniqueUploadName("report.pdf", existing, false)).toBe("report (2).pdf");
    expect(uniqueUploadName("notes.txt", existing, false)).toBe("notes (1).txt");
    expect(uniqueUploadName("photos", existing, true)).toBe("photos (1)");
    // A folder's dots are part of its name; a dotfile has no extension to keep.
    expect(uniqueUploadName("v1.2", new Set(["v1.2"]), true)).toBe("v1.2 (1)");
    expect(uniqueUploadName(".env", new Set([".env"]), false)).toBe(".env (1)");
  });

  it("applies what was decided: skip, keep both, replace, and marks everything else as new", () => {
    const uploads = [
      { name: "report.pdf", id: 1 },
      { name: "photos/a.jpg", id: 2 },
      { name: "photos/sub/b.jpg", id: 3 },
      { name: "notes.txt", id: 4 },
      { name: "new.txt", id: 5 },
    ];
    const resolved = resolveUploadConflicts(uploads, existing, { "report.pdf": "rename", photos: "replace", "notes.txt": "skip" });
    expect(resolved).toEqual([
      { name: "report (2).pdf", id: 1, replace: false },
      // Replacing a folder merges into it: its files may overwrite those inside.
      { name: "photos/a.jpg", id: 2, replace: true },
      { name: "photos/sub/b.jpg", id: 3, replace: true },
      // Nobody was asked about a new name: the server refuses rather than replace.
      { name: "new.txt", id: 5, replace: false },
    ]);
    // A kept-both folder is renamed once, for all its files; two kept-both names never collide.
    const folders = resolveUploadConflicts([{ name: "photos/a.jpg" }, { name: "photos/b.jpg" }, { name: "photos (1)/c.jpg" }], existing, { photos: "rename" });
    expect(folders.map((upload) => upload.name)).toEqual(["photos (2)/a.jpg", "photos (2)/b.jpg", "photos (1)/c.jpg"]);
    // A taken name nobody decided about is not uploaded.
    expect(resolveUploadConflicts([{ name: "report.pdf" }], existing, {})).toEqual([]);
  });

  const small = (name: string) => new File(["x"], name);
  const sentForms = () => mocks.csrfFetch.mock.calls.map(([, init]) => init.body as FormData);

  it("tells the server which uploads are believed new, and offers to replace when it disagrees", async () => {
    mocks.csrfFetch
      .mockRejectedValueOnce(new ApiError(409, { error: "/docs/a.txt 已有同名文件，未替换。", code: "CONFLICT", targetExists: true }))
      .mockResolvedValue({ relativePath: "docs/a.txt", size: 1 });
    const queue = new StorageUploadQueue();
    const [id] = queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt", replace: false }], "node");
    await vi.waitFor(() => expect(queue.getSnapshot()[0]!.state).toBe("error"));
    expect(sentForms()[0]!.get("ifExists")).toBe("fail");
    // Nothing was written, and the item says why instead of "unknown".
    expect(queue.getSnapshot()[0]).toMatchObject({ conflict: true, error: "storageUpload.exists" });
    // "Replace the existing file" is the person's answer: sent again without the guard.
    queue.resume(id!);
    await vi.waitFor(() => expect(queue.getSnapshot()[0]!.state).toBe("success"));
    expect(sentForms()[1]!.get("ifExists")).toBeNull();
    expect(queue.getSnapshot()[0]!.conflict).toBeUndefined();
  });

  it("sends no guard for an upload the person agreed to replace, or whose caller does not say", async () => {
    mocks.csrfFetch.mockResolvedValue({ relativePath: "x", size: 1 });
    const queue = new StorageUploadQueue();
    queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt", replace: true }, { file: small("b.txt"), path: "docs/b.txt" }], "node");
    await vi.waitFor(() => expect(queue.getSnapshot().every((item) => item.state === "success")).toBe(true));
    expect(sentForms().map((form) => form.get("ifExists"))).toEqual([null, null]);
  });

  it("guards the route itself: a file that is there is not replaced when the caller believed the name free", () => {
    const route = source("src/app/api/storage/local/route.ts");
    expect(route).toContain('String(formData.get("ifExists") ?? "") === "fail"');
    expect(route).toContain("if (refuseExisting && existingEntryForVersion) return targetExists();");
    // Also a file on the node that the index has not listed yet.
    expect(route).toContain("if (refuseExisting && backing) return targetExists();");
    expect(route).toContain("targetExists: true");
    // The refusal comes before the old content is snapshotted or anything is written.
    expect(route.indexOf("if (refuseExisting && existingEntryForVersion)")).toBeLessThan(route.indexOf("snapshotFileVersionBeforeOverwrite({"));
  });
});

describe("S3-P2-12: an upload with an unconfirmed result can be sent again", () => {
  const small = (name: string) => new File(["x"], name);
  const sentForms = () => mocks.csrfFetch.mock.calls.map(([, init]) => init.body as FormData);

  it("retries only when asked to, replacing what the first attempt may have written", async () => {
    mocks.csrfFetch.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ relativePath: "docs/a.txt", size: 1 });
    const queue = new StorageUploadQueue();
    const [id] = queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt", replace: false }], "node");
    await vi.waitFor(() => expect(queue.getSnapshot()[0]!.state).toBe("unknown"));
    // Resume is for paused and failed uploads: it never replays an unconfirmed one on its own.
    queue.resume(id!);
    expect(mocks.csrfFetch).toHaveBeenCalledTimes(1);
    // "Upload again" is the person's decision. The first attempt may be on the node: no guard this time.
    queue.retryUnknown(id!);
    await vi.waitFor(() => expect(queue.getSnapshot()[0]!.state).toBe("success"));
    expect(mocks.csrfFetch).toHaveBeenCalledTimes(2);
    expect(sentForms().map((form) => form.get("ifExists"))).toEqual(["fail", null]);
    // Nothing to retry on a finished item.
    queue.retryUnknown(id!);
    expect(mocks.csrfFetch).toHaveBeenCalledTimes(2);
  });

  it("lets the same file be dropped again over a failed or unconfirmed upload", async () => {
    mocks.csrfFetch
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new ApiError(403, { error: "no access" }))
      .mockResolvedValue({ relativePath: "x", size: 1 });
    const queue = new StorageUploadQueue();
    queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt", replace: false }, { file: small("b.txt"), path: "docs/b.txt", replace: false }], "node");
    await vi.waitFor(() => expect(queue.getSnapshot().map((item) => item.state).sort()).toEqual(["error", "unknown"]));
    // It used to be refused as "duplicate destination", with no button to retry either.
    const ids = queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt", replace: false }, { file: small("b.txt"), path: "docs/b.txt", replace: false }], "node");
    expect(ids).toHaveLength(2);
    expect(queue.getSnapshot()).toHaveLength(2);
    await vi.waitFor(() => expect(queue.getSnapshot().every((item) => item.state === "success")).toBe(true));
    const resent = sentForms().slice(2);
    // The unconfirmed one may have been written and is replaced; the refused one was not, and keeps its guard.
    expect(resent.find((form) => form.get("relativePath") === "docs/a.txt")!.get("ifExists")).toBeNull();
    expect(resent.find((form) => form.get("relativePath") === "docs/b.txt")!.get("ifExists")).toBe("fail");
  });

  it("still refuses a second upload to a destination that is on its way, and can drop an unconfirmed item", async () => {
    let finish: (value: unknown) => void = () => undefined;
    mocks.csrfFetch.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockRejectedValueOnce(new TypeError("offline"));
    const queue = new StorageUploadQueue();
    queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt" }], "node");
    expect(() => queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt" }], "node")).toThrow("storageUpload.duplicate");
    finish({ relativePath: "docs/a.txt", size: 1 });
    const [unknown] = queue.enqueue([{ file: small("c.txt"), path: "docs/c.txt" }], "node");
    await vi.waitFor(() => expect(queue.getSnapshot().find((item) => item.id === unknown)!.state).toBe("unknown"));
    queue.dismiss(unknown!);
    expect(queue.getSnapshot().some((item) => item.id === unknown)).toBe(false);
  });

  it("shows the buttons: upload again and remove for an unconfirmed item, replace for a taken name", () => {
    const panel = source("src/components/storage/storage-upload-provider.tsx");
    expect(panel).toContain('["paused", "error", "cancel-error", "unknown"].includes(item.state)');
    expect(panel).toContain("queue.retryUnknown(item.id)");
    expect(panel).toContain("queue.dismiss(item.id)");
    expect(panel).toContain('"storageUpload.replace"');
    for (const key of ["storageUpload.retryUnknown", "storageUpload.replace", "storageUpload.dismiss", "storageUpload.exists"]) {
      expect(uploadCopy.zh[key], key).toBeTruthy();
      expect(uploadCopy.en[key], key).toBeTruthy();
    }
  });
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

  it("decides by the caller's permission in the route, and says on the form how the path is read", () => {
    expect(source("src/app/api/downloads/route-post.ts")).toContain('{ nodeRelative: !sessionHasPermission(session, "storage:manage-node") }');
    expect(source("src/app/downloads/page.tsx")).toContain("nodeRelativePaths: !viewConnection");
    expect(source("src/app/downloads/create-download-form.tsx")).toContain('t("downloadsPage.form.savePathRelativeHint")');
    expect(downloadsPageCopy.zh["downloadsPage.form.savePathRelativeHint"]).toContain("/movies");
    expect(downloadsPageCopy.en["downloadsPage.form.savePathRelativeHint"]).toContain("/movies");
  });
});

describe("S3-P2-7: byte ranges on a shared file", () => {
  const range = (header: string | null, size: number, extra: Record<string, string> = {}) =>
    requestedShareRange(new Request("https://hub.example/api/share/t", { headers: { ...(header === null ? {} : { range: header }), ...extra } }), size);

  it("reads the one range a player asks for", () => {
    expect(range("bytes=0-", 1000)).toEqual({ start: 0, end: 999 });
    expect(range("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(range("bytes=500-", 1000)).toEqual({ start: 500, end: 999 });
    expect(range("bytes=990-5000", 1000)).toEqual({ start: 990, end: 999 });
    // The last bytes, where a film keeps its index.
    expect(range("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    // More than there is: the whole file, which starts at its first byte (and so counts as a download).
    expect(range("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
  });

  it("says when a range lies past the end, and serves the whole file for what it does not understand", () => {
    expect(range("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(range("bytes=-0", 1000)).toBe("unsatisfiable");
    expect(range("bytes=0-", 0)).toBe("unsatisfiable");
    for (const whole of [null, "", "bytes=", "bytes=-", "items=0-5", "bytes=0-5,10-15", "bytes=5-2", "bytes=a-b", "bytes=99999999999999999999-"]) {
      expect(range(whole, 1000), String(whole)).toBeNull();
    }
    // No validator to compare an If-Range with.
    expect(range("bytes=500-", 1000, { "if-range": '"etag"' })).toBeNull();
  });

  it("counts a download once: not for a file this browser was counted for, nor for a later range of it", () => {
    const route = source("src/app/api/share/[token]/route.ts");
    expect(route).toContain("const passCovers = viewPass?.covers(share.id, target.targetPath) ?? false;");
    // A later range belongs to a counted download only for the browser that holds its pass. Matching the
    // access log by address and browser name let anyone continue it (FR2-P2-3) and is gone.
    expect(route).not.toContain("delivery.start > 0");
    expect(route).toContain("if (!passCovers) {");
    // The pass is given only after a counted download.
    expect(route).toMatch(/if \(receipt\) \{\s+const pass = extendShareViewPass/);
    // HEAD never counts, as before.
    // A preview-only look (S3-4) is never counted: the counting branch skips it.
    expect(route).toContain("if (!head && response.ok && !previewOnly) {");
  });
});

describe("S3-P2-9: a running sync can be stopped, and a job edited", () => {
  const session = { userId: "u1", roles: ["operator"], currentTeamId: "team-1" } as never;

  it("marks the run so that its runner stops it, wherever that runner is", async () => {
    mocks.getSyncJob.mockResolvedValue({ id: "job-1", status: "RUNNING", activeRunId: "run-1~endpoints" });
    mocks.syncUpdateMany.mockResolvedValue({ count: 1 });

    expect(await requestSyncJobCancel("job-1", session)).toEqual({ id: "job-1", runId: "run-1~endpoints" });

    // With the rights running the job takes.
    expect(mocks.getSyncJob).toHaveBeenCalledWith("job-1", session, true);
    expect(mocks.reach).toHaveBeenCalledWith(expect.objectContaining({ id: "job-1" }), session);
    // Only that run: a job that finished and started again meanwhile is not stopped by an old click.
    expect(mocks.syncUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "RUNNING", activeRunId: "run-1~endpoints" },
      data: { lastSyncResult: SYNC_CANCEL_REQUESTED },
    });
  });

  it("refuses when there is nothing to stop, and for a job the caller may not run", async () => {
    mocks.getSyncJob.mockResolvedValueOnce(null);
    await expect(requestSyncJobCancel("job-1", session)).rejects.toBeInstanceOf(NotFoundError);

    for (const job of [
      { id: "job-1", status: "IDLE", activeRunId: null },
      { id: "job-1", status: "ERROR", activeRunId: null },
      // Past the transfer: only removing what the run left on the servers.
      { id: "job-1", status: "RUNNING", activeRunId: "cleanup:run-1~endpoints" },
    ]) {
      mocks.getSyncJob.mockResolvedValueOnce(job);
      await expect(requestSyncJobCancel("job-1", session)).rejects.toBeInstanceOf(ValidationError);
    }
    // The run ended between the look and the mark.
    mocks.getSyncJob.mockResolvedValueOnce({ id: "job-1", status: "RUNNING", activeRunId: "run-1" });
    mocks.syncUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(requestSyncJobCancel("job-1", session)).rejects.toBeInstanceOf(ValidationError);

    mocks.syncUpdateMany.mockClear();
    mocks.getSyncJob.mockResolvedValueOnce({ id: "job-1", status: "RUNNING", activeRunId: "run-1" });
    mocks.reach.mockRejectedValueOnce(new Error("no access to the target"));
    await expect(requestSyncJobCancel("job-1", session)).rejects.toThrow("no access to the target");
    expect(mocks.syncUpdateMany).not.toHaveBeenCalled();
  });

  it("stops the transfer only, cleans up as after any run, and leaves the job idle", () => {
    const runtime = source("src/lib/sync/service-runtime.ts");
    // The transfer listens to the cancel signal; the clean-up commands in `finally` do not.
    expect(runtime).toContain("signal: input.cancelSignal ? AbortSignal.any([input.signal, input.cancelSignal]) : input.signal,");
    expect(runtime).toContain("if (row?.lastSyncResult === SYNC_CANCEL_REQUESTED) cancel.abort(new SyncCancelledError());");
    expect(runtime).toContain('await finish("IDLE", SYNC_CANCELLED_RESULT, {');
    // A cancelled return leg is a cancelled run, not a "partial" one.
    expect(runtime).toContain("if (cancel.signal.aborted) throw revErr;");
    expect(new SyncCancelledError().message).toBe(SYNC_CANCELLED_RESULT);
    // The scheduler does not start a cancelled job over at its next tick.
    expect(source("src/lib/sync/sync-schedule-worker.ts")).toContain('job.status === "ERROR" || job.lastSyncResult === SYNC_CANCELLED_RESULT');
  });

  it("words the two new results, and offers Stop and Edit over the existing PATCH", () => {
    const t = (key: string) => filesPageCopy.zh[key] ?? key;
    expect(syncResultLabel(SYNC_CANCEL_REQUESTED, t)).toBe(filesPageCopy.zh["filesPage.syncJobs.result.cancelRequested"]);
    expect(syncResultLabel(` ${SYNC_CANCELLED_RESULT} `, t)).toBe(filesPageCopy.zh["filesPage.syncJobs.result.cancelled"]);
    expect(syncResultLabel("Success: 3 files, 1 KB, 2s", t)).toBe(t("filesPage.syncJobs.result.oneWay"));

    const route = source("src/app/api/sync-jobs/[id]/route.ts");
    expect(route).toContain('action: z.literal("cancel").optional()');
    expect(route).toContain("deleteOrphans: z.boolean().optional()");
    expect(route).toContain("await requestSyncJobCancel(id, session)");
    const panel = source("src/components/storage/bidirectional-sync-panel.tsx");
    expect(panel).toContain('api.patch(`/api/sync-jobs/${id}`, { action: "cancel" })');
    // Edit sends what changed: name, paths, schedule, compression, and deleting on the target for a mirror.
    for (const field of ["body.name", "body.sourcePath", "body.targetPath", "body.schedule", "body.compress", "body.deleteOrphans"]) expect(panel).toContain(field);
    // Switching deletion on, or moving its target, is confirmed against the target it will act on.
    expect(panel).toContain('setPendingDestructive({ kind: "edit", id: job.id, target: editTarget })');
    // The edit dialog gives way to that confirmation: the two never stack.
    expect(panel).toContain("open={Boolean(editing) && !pendingDestructive}");
  });
});

describe("S3-P2-10: the WebDAV address and its setup", () => {
  const headers = (init: Record<string, string>) => new Headers(init);

  it("shows the configured public address when there is one", () => {
    expect(resolveWebDavPublicOrigin({ baseUrl: "https://hub.example.com/", headers: headers({ host: "10.0.0.5:3000" }) }))
      .toEqual({ origin: "https://hub.example.com", source: "configured" });
    // A setting that is no address does not become one.
    expect(resolveWebDavPublicOrigin({ baseUrl: "hub.example.com", headers: headers({ host: "files.example.com" }) }))
      .toEqual({ origin: "https://files.example.com", source: "request" });
    expect(resolveWebDavPublicOrigin({ baseUrl: "ftp://hub.example.com", headers: headers({ host: "files.example.com" }) }).source).toBe("request");
  });

  it("does not turn a missing x-forwarded-proto into http", () => {
    // The bug: an HTTPS site behind a proxy that does not send the header showed http://.
    expect(resolveWebDavPublicOrigin({ headers: headers({ host: "files.example.com" }) }).origin).toBe("https://files.example.com");
    expect(resolveWebDavPublicOrigin({ headers: headers({ "x-forwarded-host": "files.example.com, internal", host: "127.0.0.1:3000" }) }).origin).toBe("https://files.example.com");
    // What a proxy does say is believed, in every header it may use.
    expect(forwardedScheme(headers({ "x-forwarded-proto": "https, http" }))).toBe("https");
    expect(forwardedScheme(headers({ "x-forwarded-proto": "http" }))).toBe("http");
    expect(forwardedScheme(headers({ forwarded: 'for=203.0.113.5;proto=https;host="files.example.com"' }))).toBe("https");
    expect(forwardedScheme(headers({ "x-forwarded-ssl": "on" }))).toBe("https");
    expect(forwardedScheme(headers({ "x-forwarded-port": "443" }))).toBe("https");
    expect(forwardedScheme(headers({ "cf-visitor": '{"scheme":"https"}' }))).toBe("https");
    expect(forwardedScheme(headers({ host: "files.example.com" }))).toBeNull();
    expect(resolveWebDavPublicOrigin({ headers: headers({ host: "files.example.com", "x-forwarded-proto": "http" }) }).origin).toBe("http://files.example.com");
  });

  it("keeps http for a development or LAN address that says nothing", () => {
    for (const host of ["localhost:3000", "127.0.0.1:3000", "192.168.1.20", "10.0.0.5:8080", "172.20.0.2", "nas", "hub.local", "[::1]:3000", "[fd00::1]"]) {
      expect(isLocalNetworkHost(host), host).toBe(true);
      expect(resolveWebDavPublicOrigin({ headers: headers({ host }) }).origin).toBe(`http://${host}`);
    }
    for (const host of ["files.example.com", "8.8.8.8", "172.32.0.1", "fdroid.example.org", "[2001:db8::1]"]) expect(isLocalNetworkHost(host), host).toBe(false);
    expect(resolveWebDavPublicOrigin({ headers: headers({}) })).toEqual({ origin: "", source: "request" });
  });

  it("prefers the address the browser is on over the server's reading of the request", () => {
    const panel = source("src/components/storage/webdav-setup-panel.tsx");
    expect(panel).toContain('const shownOrigin = originSource === "configured" ? origin : browserOrigin || origin;');
    expect(source("src/app/files/webdav/page.tsx")).toContain("resolveWebDavPublicOrigin({ baseUrl: config.app.baseUrl, headers: await headers() })");
    expect(source("src/app/files/webdav/page.tsx")).not.toContain('?? "http"');
  });

  const reply = (status: number, dav = true) => new Response(null, { status, headers: dav ? { DAV: "1" } : {} });

  it("tests the connection the way a client starts: OPTIONS, then a listing with the token", async () => {
    const url = "https://hub.example.com/api/webdav/node-1/";
    const request = vi.fn(async () => reply(204)) as unknown as typeof fetch;
    expect(await testWebDavEndpoint(url, "", request)).toEqual({ state: "reachable" });
    expect(vi.mocked(request)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(request).mock.calls[0]).toEqual([url, { method: "OPTIONS", credentials: "omit", cache: "no-store" }]);

    const authorized = vi.fn().mockResolvedValueOnce(reply(204)).mockResolvedValueOnce(reply(207)) as unknown as typeof fetch;
    expect(await testWebDavEndpoint(url, "vch_token", authorized)).toEqual({ state: "authorized" });
    // The token travels as a header to this installation, never in the address, and no cookie goes along.
    expect(vi.mocked(authorized).mock.calls[1]).toEqual([url, {
      method: "PROPFIND", credentials: "omit", cache: "no-store", headers: { Authorization: "Bearer vch_token", Depth: "0" },
    }]);
  });

  it("says what is wrong in the terms of the answer", async () => {
    const url = "https://hub.example.com/api/webdav/node-1/";
    const after = (status: number) => vi.fn().mockResolvedValueOnce(reply(204)).mockResolvedValueOnce(reply(status)) as unknown as typeof fetch;
    expect(await testWebDavEndpoint(url, "t", after(401))).toEqual({ state: "unauthorized", status: 401 });
    expect(await testWebDavEndpoint(url, "t", after(403))).toEqual({ state: "forbidden", status: 403 });
    expect(await testWebDavEndpoint(url, "t", after(404))).toEqual({ state: "notFound", status: 404 });
    expect(await testWebDavEndpoint(url, "t", after(429))).toEqual({ state: "rateLimited", status: 429 });
    // A proxy that does not pass PROPFIND on.
    expect(await testWebDavEndpoint(url, "t", after(405))).toEqual({ state: "unexpected", status: 405 });
    // Something answers, but it is not the WebDAV endpoint.
    expect(await testWebDavEndpoint(url, "", (async () => reply(200, false)) as unknown as typeof fetch)).toEqual({ state: "notDav", status: 200 });
    expect(await testWebDavEndpoint(url, "", (async () => reply(502)) as unknown as typeof fetch)).toEqual({ state: "unexpected", status: 502 });
    expect(await testWebDavEndpoint(url, "", (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch)).toEqual({ state: "network" });
    // Every outcome has its sentence, in both languages.
    for (const state of ["reachable", "authorized", "unauthorized", "forbidden", "notFound", "rateLimited", "notDav", "unexpected", "network"]) {
      expect(filesPageCopy.zh[`filesPage.webdav.test.result.${state}`], state).toBeTruthy();
      expect(filesPageCopy.en[`filesPage.webdav.test.result.${state}`], state).toBeTruthy();
    }
  });

  it("says which clients work instead of claiming locks it does not have", () => {
    // LOCK and UNLOCK are not implemented: the endpoint keeps advertising class 1 and the page says what follows.
    const handler = source("src/lib/webdav/handler.ts");
    expect(handler).toContain('DAV: "1"');
    expect(handler).not.toMatch(/WEBDAV_ALLOW_HEADER = "[^"]*LOCK/);
    expect(filesPageCopy.en["filesPage.webdav.clients.noLocks"]).toContain("405");
    expect(filesPageCopy.en["filesPage.webdav.clients.verified"]).toMatch(/rclone.*cadaver/);
    expect(filesPageCopy.zh["filesPage.webdav.clients.davfs"]).toContain("use_locks 0");
  });
});

describe("S3-P2-11: the file Agent", () => {
  const pairing = { hub: "https://hub.example.com", token: "vcf_secret", root: " /srv/backups ", writable: false };

  it("fills the configuration in, instead of handing over an empty root", () => {
    expect(JSON.parse(buildFileAgentConfig(pairing))).toEqual({ hub: "https://hub.example.com", token: "vcf_secret", root: "/srv/backups", writable: false });
    // Exactly the four fields the Agent accepts: it refuses a configuration with any other.
    expect(Object.keys(JSON.parse(buildFileAgentConfig({ ...pairing, writable: true })))).toEqual(["hub", "token", "root", "writable"]);
  });

  it("gives the commands for Linux: a file only the Agent's account reads, then the start", () => {
    const commands = buildFileAgentCommands({ ...pairing, platform: "linux" });
    expect(commands).toContain("install -d -m 700 ~/.config/vcontrolhub");
    expect(commands).toContain(`(umask 077 && cat > ${FILE_AGENT_CONFIG_PATH.linux} <<'VCH_FILE_AGENT'`);
    expect(commands).toContain('"root": "/srv/backups"');
    expect(commands.trim().split("\n").at(-1)).toBe(`./vch-files -config ${FILE_AGENT_CONFIG_PATH.linux}`);
    // Not as root: the account that runs these runs the Agent.
    expect(commands).not.toContain("sudo");
  });

  it("gives the commands for Windows, with the path escaped and no byte-order mark", () => {
    const commands = buildFileAgentCommands({ ...pairing, root: "D:\\Backups", writable: true, platform: "windows" });
    expect(commands).toContain('"root": "D:\\\\Backups"');
    expect(commands).toContain('"writable": true');
    // Set-Content -Encoding utf8 writes a BOM in Windows PowerShell, which the Agent's JSON reader refuses.
    expect(commands).toContain(`[System.IO.File]::WriteAllText('${FILE_AGENT_CONFIG_PATH.windows}', $config)`);
    expect(commands).not.toContain("Set-Content");
    expect(commands).toContain("/inheritance:r");
    expect(commands.trim().split("\n").at(-1)).toBe(`.\\vch-files.exe -config ${FILE_AGENT_CONFIG_PATH.windows}`);
  });

  it("adds the flag an http hub needs, and only then", () => {
    expect(buildFileAgentCommands({ ...pairing, hub: "http://192.168.1.10:3000", platform: "linux" }).trim().endsWith("-allow-insecure-http")).toBe(true);
    expect(buildFileAgentCommands({ ...pairing, hub: "http://192.168.1.10:3000", platform: "windows" }).trim().endsWith("-allow-insecure-http")).toBe(true);
    expect(buildFileAgentCommands({ ...pairing, platform: "linux" })).not.toContain("-allow-insecure-http");
  });

  it("knows an absolute shared directory from a relative one or a disk root", () => {
    for (const root of ["/srv/backups", " /data ", "/a/b/"]) expect(isAbsoluteAgentRoot(root, "linux"), root).toBe(true);
    for (const root of ["", "/", "//", "backups", "./backups", "D:\\Backups"]) expect(isAbsoluteAgentRoot(root, "linux"), root).toBe(false);
    for (const root of ["D:\\Backups", "c:/data"]) expect(isAbsoluteAgentRoot(root, "windows"), root).toBe(true);
    for (const root of ["", "D:\\", "D:", "Backups", "/srv/backups"]) expect(isAbsoluteAgentRoot(root, "windows"), root).toBe(false);
  });

  it("walks through the setup on the pairing card", () => {
    const card = source("src/app/storage/file-agent-pairing.tsx");
    expect(card).toContain("buildFileAgentCommands(setup)");
    expect(card).toContain('copy("commands", buildFileAgentCommands(setup))');
    expect(card).toContain('copy("config", buildFileAgentConfig(setup))');
    // The commands are copied once the directory is a usable one.
    expect(card).toContain("disabled={!rootReady}");
    for (const key of ["storagePage.agent.stepDirectory", "storagePage.agent.stepProgram", "storagePage.agent.stepCommands", "storagePage.agent.insecureHub", "storagePage.agent.tokenOnce"]) {
      expect(storagePageCopy.zh[key], key).toBeTruthy();
      expect(storagePageCopy.en[key], key).toBeTruthy();
    }
  });

  it("reads files with several hard links, and still changes only files with one (Go)", () => {
    const linux = source("agent-files/regular_linux.go");
    const windows = source("agent-files/regular_windows.go");
    // rsync --link-dest and rsnapshot backups consist of hard-linked files: they could be listed, never read.
    expect(linux).toMatch(/func readableLink\(_ \*os\.File, st os\.FileInfo\) bool \{\s+raw, ok := st\.Sys\(\)\.\(\*syscall\.Stat_t\)\s+return ok && raw\.Nlink >= 1/);
    expect(windows).toContain("i.NumberOfLinks >= 1 && i.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0");
    // The rule for changes is untouched.
    expect(linux).toMatch(/func singleLink\(_ \*os\.File, st os\.FileInfo\) bool \{\s+raw, ok := st\.Sys\(\)\.\(\*syscall\.Stat_t\)\s+return ok && raw\.Nlink == 1/);
    expect(windows).toContain("i.NumberOfLinks == 1 && i.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0");

    const files = source("agent-files/files.go");
    // Only a read-only open may accept more links, and only where it was asked for.
    expect(files).toContain("!(singleLink(f, st) || (anyLinkCount && flags == os.O_RDONLY && readableLink(f, st)))");
    expect(files).toContain("return s.openRegularLinks(name, flags, false)");
    expect(files).toContain("return s.openRegularLinks(name, os.O_RDONLY, true)");
    // Reading and checksumming use it; the move's identity check and every write keep the strict open.
    expect(files.match(/s\.openRegularForRead\(/g)).toHaveLength(1);
    expect(files).toContain("open := s.openRegularForRead");
    expect(files).toContain("open = func(name string) (*os.File, error) { return s.openRegular(name, os.O_RDONLY) }");
    expect(source("agent-files/delete.go")).toContain("!singleLink(original, st)");
    for (const file of ["agent-files/copy.go", "agent-files/publish.go", "agent-files/receipts.go", "agent-files/delete.go"]) {
      expect(source(file), file).not.toContain("openRegularForRead");
      expect(source(file), file).not.toContain("readableLink");
    }
  });

  it("stops on SIGTERM, says why a poll failed, and names the way to an http hub (Go)", () => {
    const main = source("agent-files/main.go");
    expect(main).toContain("signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)");
    expect(main).not.toContain("file Agent poll unavailable");
    expect(main).toContain('log.Print("file Agent poll failed: " + failure)');
    expect(main).toContain('flag.Bool("allow-insecure-http", false,');
    expect(main).toContain('case hub.Scheme == "http" && allowInsecureHTTP:');
    // Without the flag an http hub is still refused, now with the reason and the way out.
    expect(main).toMatch(/case hub\.Scheme == "http":\s+return nil, errors\.New\("the hub address uses http/);
    const tests = source("agent-files/main_test.go");
    expect(tests).toContain("TestHubAddressNeedsHTTPSUnlessAllowed");
    expect(tests).toContain("TestPollFailureSaysWhy");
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

  it("names the real limit of a shared folder's file list", () => {
    // The page said "200" while it lists a thousand.
    for (const copy of [sharePageCopy.zh, sharePageCopy.en]) {
      expect(copy["sharePage.maxIndexed"]).toContain("{max}");
      expect(copy["sharePage.maxIndexed"]).not.toContain("200");
    }
    expect(SHARE_DIRECTORY_LIST_LIMIT).toBe(1000);
    expect(source("src/app/share/[token]/page.tsx")).toContain('t("sharePage.maxIndexed", locale, { max: SHARE_DIRECTORY_LIST_LIMIT })');
  });

  it("clears an active search with Enter on an emptied box", () => {
    expect(source("src/app/files/files-browser-spa.tsx")).toContain("if (data.searchQuery || contentSearch.state.lastQuery) clearSearch();");
    // The search form no longer swallows an empty submit.
    expect(source("src/app/files/drive-toolbar.tsx")).not.toContain("if (value.trim()) onSubmit();");
  });

  it("keeps the two languages of every dictionary it touched in step", () => {
    for (const [name, copy] of Object.entries({ archivePreviewCopy, downloadsPageCopy, uploadCopy, filesPageCopy, recycleBinCopy, sharePageCopy, storageHardeningCopy, storagePageCopy })) {
      expect(Object.keys(copy.en).sort(), name).toEqual(Object.keys(copy.zh).sort());
    }
    // The recycle bin's new sentences (S3-P2-1) and the relock notice (S3-P2-6).
    for (const key of ["recycleBinSection.emptyBin.action", "recycleBinSection.emptyBin.confirmNode", "recycleBinSection.contains", "recycleBinSection.filter.node"]) {
      expect(recycleBinCopy.zh[key], key).toBeTruthy();
    }
    expect(sharePageCopy.en["sharePage.relock"]).toContain("password");
  });
});
