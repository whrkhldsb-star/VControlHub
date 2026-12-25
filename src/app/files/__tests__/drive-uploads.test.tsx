import { act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { FilesApiResponse } from "../files-browser-helpers";

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("@/components/storage/storage-upload-provider", () => ({ useStorageUploads: () => ({ enqueue }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

import { useDriveUploads } from "../drive-uploads";

const folderOnScreen = { currentPath: "docs", nodeIdFilter: "node_1", folders: [], files: [], searchQuery: "" } as unknown as FilesApiResponse;

function renderUploads() {
  return renderHookWithI18n(() => useDriveUploads({
    data: folderOnScreen, canEdit: true, directUpload: true, setUploadOpen: vi.fn(), setPendingUploadFiles: vi.fn(),
  }));
}

describe("useDriveUploads", () => {
  it("says the upload failed when the queue refuses with an error that carries no message", async () => {
    enqueue.mockImplementationOnce(() => { throw new Error(""); });
    const { result } = renderUploads();
    await act(() => result.current.startUpload(() => [new File(["x"], "notes.txt")]));
    expect(enqueue).toHaveBeenCalledOnce();
    expect(result.current.dropError).toBe("上传失败");
  });

  it("says so too when reading the dropped files fails without a message", async () => {
    const { result } = renderUploads();
    await act(() => result.current.startUpload(() => Promise.reject(new Error(""))));
    expect(result.current.dropError).toBe("上传失败");
  });

  it("still puts a refusal of the upload queue into words", async () => {
    enqueue.mockImplementationOnce(() => { throw new Error("storageUpload.queueFull"); });
    const { result } = renderUploads();
    await act(() => result.current.startUpload(() => [new File(["x"], "notes.txt")]));
    expect(result.current.dropError).toContain("队列最多容纳 1000 个文件");
  });
});
