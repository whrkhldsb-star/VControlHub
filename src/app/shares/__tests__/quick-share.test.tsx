import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StorageUploadProvider, useStorageUploads } from "@/components/storage/storage-upload-provider";
import { api, ApiError } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { QuickShare } from "../quick-share";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const nodes = [
  { id: "other", name: "Other drive", isDefault: false },
  { id: "home", name: "Home drive", isDefault: true },
];
const uploadLabel = "选择文件或拖到这里，上传并分享";
const panel = () => render(<QuickShare nodes={nodes} directory="QuickShare" />);

function DriveUpload() {
  const queue = useStorageUploads();
  return <button onClick={() => queue.enqueue([{ file: new File(["private"], "private.txt"), path: "private.txt", replace: false }], "home")}>Drive upload</button>;
}

afterEach(() => {
  vi.restoreAllMocks();
  router.refresh.mockClear();
});

describe("quick share", () => {
  it("shares the confirmed upload on its original node and keeps the link available to copy", async () => {
    const user = userEvent.setup();
    const upload = Promise.withResolvers<{ relativePath: string; size: number }>();
    const post = vi.spyOn(api, "post").mockReturnValueOnce(upload.promise).mockResolvedValueOnce({ token: "first-link" });
    panel();
    const select = screen.getByRole("combobox", { name: "上传到存储节点" });
    expect(select).toHaveValue("home");
    const file = new File(["example"], "report.txt");
    await user.upload(screen.getByLabelText(uploadLabel), file);
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/storage/local", expect.any(FormData));
    const body = post.mock.calls[0]![1] as FormData;
    expect(body.get("storageNodeId")).toBe("home");
    expect(body.get("ifExists")).toBe("fail");
    expect(body.get("relativePath")).toMatch(/^QuickShare\/[^/]+\/report\.txt$/);
    await user.selectOptions(select, "other");
    await act(async () => upload.resolve({ relativePath: "QuickShare/confirmed/report.txt", size: 7 }));
    const link = await screen.findByRole("link");
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith("/api/share-links", {
      storageNodeId: "home", path: "QuickShare/confirmed/report.txt", entryType: "FILE", quick: true,
    });
    expect(link).toHaveAttribute("href", `${location.origin}/share/first-link`);
    await user.click(screen.getByRole("button", { name: "复制链接" }));
    expect(await navigator.clipboard.readText()).toBe(link.textContent);
    await waitFor(() => expect(router.refresh).toHaveBeenCalledOnce());
  });

  it("keeps both same-name uploads separate and retries just the failed link", async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(api, "post")
      .mockImplementationOnce(async (_url, body) => ({ relativePath: (body as FormData).get("relativePath"), size: 1 }))
      .mockResolvedValueOnce({ token: "kept" })
      .mockImplementationOnce(async (_url, body) => ({ relativePath: (body as FormData).get("relativePath"), size: 1 }))
      .mockRejectedValueOnce(new Error("Try later"))
      .mockResolvedValueOnce({ token: "recovered" });
    panel();
    const drop = screen.getByRole("button", { name: uploadLabel });
    fireEvent.drop(drop, { dataTransfer: { files: [new File(["a"], "same.txt")] } });
    expect(await screen.findByText(/\/share\/kept/)).toBeVisible();
    fireEvent.drop(drop, { dataTransfer: { files: [new File(["b"], "same.txt")] } });
    await user.click(await screen.findByRole("button", { name: "重新生成链接" }));
    expect(await screen.findByText(/\/share\/recovered/)).toBeVisible();
    expect(screen.getByText(/\/share\/kept/)).toBeVisible();
    expect(post.mock.calls.map(([url]) => url)).toEqual([
      "/api/storage/local", "/api/share-links", "/api/storage/local", "/api/share-links", "/api/share-links",
    ]);
    expect(post.mock.calls[1]![1]).not.toEqual(post.mock.calls[3]![1]);
    expect(post.mock.calls[4]).toEqual(post.mock.calls[3]);
  });

  it("does not publish a failed upload or a dropped directory", async () => {
    const post = vi.spyOn(api, "post").mockRejectedValueOnce(new ApiError(403, { message: "Write denied" }));
    panel();
    const drop = screen.getByRole("button", { name: uploadLabel });
    const files = [new File(["x"], "file.txt")];
    fireEvent.drop(drop, { dataTransfer: { files, items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] } });
    expect(post).not.toHaveBeenCalled();
    fireEvent.drop(drop, { dataTransfer: { files } });
    await waitFor(() => expect(screen.getByText("Write denied")).toBeVisible());
    expect(post).toHaveBeenCalledOnce();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("publishes only the selected files when the drive shares the same upload queue", async () => {
    const post = vi.spyOn(api, "post").mockImplementation(async (url, body) => {
      if (url === "/api/storage/local") return { relativePath: (body as FormData).get("relativePath"), size: 1 };
      return { token: (body as { path: string }).path.split("/").pop() };
    });
    render(
      <StorageUploadProvider scope="user:team">
        <DriveUpload />
        <QuickShare nodes={nodes} directory="QuickShare" />
      </StorageUploadProvider>,
    );
    fireEvent.click(screen.getByText("Drive upload"));
    fireEvent.change(screen.getByLabelText(uploadLabel), { target: { files: [new File(["a"], "one.txt"), new File(["b"], "two.txt")] } });
    expect(await screen.findByText(/\/share\/one.txt/)).toBeVisible();
    expect(await screen.findByText(/\/share\/two.txt/)).toBeVisible();
    expect(post.mock.calls.filter(([url]) => url === "/api/share-links")).toHaveLength(2);
    expect(screen.queryByText(/private.txt/)).toBeNull();
  });
});
