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
  post: vi.fn(),
  getSyncJob: vi.fn(),
  reach: vi.fn(),
  syncUpdateMany: vi.fn(),
}));
vi.mock("@/lib/http/api-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/http/api-client")>(),
  api: { post: mocks.post },
}));
import {
  findUploadConflicts,
  resolveUploadConflicts,
  uniqueUploadName,
  uploadTopLevelName,
} from "@/components/storage/file-upload-helpers";
import { StorageUploadQueue } from "@/components/storage/storage-upload-queue";
import { ApiError } from "@/lib/http/api-client-error";
import * as uploadCopy from "@/lib/i18n/dictionaries/file-upload-dropzone";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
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
  const sentForms = () => mocks.post.mock.calls.map(([, body]) => body as FormData);

  it("tells the server which uploads are believed new, and offers to replace when it disagrees", async () => {
    mocks.post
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
    mocks.post.mockResolvedValue({ relativePath: "x", size: 1 });
    const queue = new StorageUploadQueue();
    queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt", replace: true }, { file: small("b.txt"), path: "docs/b.txt" }], "node");
    await vi.waitFor(() => expect(queue.getSnapshot().every((item) => item.state === "success")).toBe(true));
    expect(sentForms().map((form) => form.get("ifExists"))).toEqual([null, null]);
  });

  it("guards the single upload: a file that is there is not replaced when the caller believed the name free", () => {
    const route = source("src/lib/storage/single-upload.ts");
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
  const sentForms = () => mocks.post.mock.calls.map(([, body]) => body as FormData);

  it("retries only when asked to, replacing what the first attempt may have written", async () => {
    mocks.post.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({ relativePath: "docs/a.txt", size: 1 });
    const queue = new StorageUploadQueue();
    const [id] = queue.enqueue([{ file: small("a.txt"), path: "docs/a.txt", replace: false }], "node");
    await vi.waitFor(() => expect(queue.getSnapshot()[0]!.state).toBe("unknown"));
    // Resume is for paused and failed uploads: it never replays an unconfirmed one on its own.
    queue.resume(id!);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    // "Upload again" is the person's decision. The first attempt may be on the node: no guard this time.
    queue.retryUnknown(id!);
    await vi.waitFor(() => expect(queue.getSnapshot()[0]!.state).toBe("success"));
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(sentForms().map((form) => form.get("ifExists"))).toEqual(["fail", null]);
    // Nothing to retry on a finished item.
    queue.retryUnknown(id!);
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("lets the same file be dropped again over a failed or unconfirmed upload", async () => {
    mocks.post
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
    mocks.post.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockRejectedValueOnce(new TypeError("offline"));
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
