import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/api-client-error";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const mocks = vi.hoisted(() => ({
  remove: vi.fn(),
  submit: vi.fn(),
  get: vi.fn(), post: vi.fn(), patch: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("../file-operation-controls", () => ({ submitFileOperation: mocks.submit, openFileOperations: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.get, post: mocks.post, patch: mocks.patch, delete: mocks.remove } }));
vi.mock("@/components/toast-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/toast-provider")>()),
  useToast: () => ({ addToast: mocks.toast }),
}));

import { FileActionsProvider, useFileActions, type FileActionTarget } from "../file-actions";

const photo: FileActionTarget = { id: "f1", name: "屏幕截图 2026-10-01 14.31.png", entryType: "FILE", relativePath: "pics/屏幕截图 2026-10-01 14.31.png", storageNodeId: "n1", storageNodeName: "本机" };
const report: FileActionTarget = { id: "f2", name: "report.pdf", entryType: "FILE", relativePath: "pics/report.pdf", storageNodeId: "n1" };
const bundle: FileActionTarget = { id: "z1", name: "site.zip", entryType: "FILE", relativePath: "downloads/site.zip", storageNodeId: "n1" };
const docs: FileActionTarget = { id: "d1", name: "docs", entryType: "DIRECTORY", relativePath: "docs", storageNodeId: "n1" };

function Buttons() {
  const actions = useFileActions();
  return (
    <>
      <button type="button" onClick={() => actions.rename(photo)}>do-rename</button>
      <button type="button" onClick={() => actions.move([photo])}>do-move-one</button>
      <button type="button" onClick={() => actions.move([photo, report])}>do-move-two</button>
      <button type="button" onClick={() => actions.move([docs])}>do-move-folder</button>
      <button type="button" onClick={() => actions.copy([photo, report])}>do-copy</button>
      <button type="button" onClick={() => actions.remove([photo])}>do-delete-one</button>
      <button type="button" onClick={() => actions.remove([photo, report])}>do-delete-two</button>
      <button type="button" onClick={() => actions.share([photo])}>do-share</button>
      <button type="button" onClick={() => actions.share([photo, report])}>do-share-two</button>
      <button type="button" onClick={() => actions.share(Array.from({ length: 51 }, (_, index) => ({ ...report, id: `many-${index}`, name: `file-${index}.pdf` })))}>do-share-too-many</button>
      <button type="button" onClick={() => actions.editTags(photo)}>do-tags</button>
      <button type="button" onClick={() => void actions.toggleFavorite({ ...photo, favorite: true })}>do-unstar</button>
      <button type="button" onClick={() => void actions.extract(bundle)}>do-extract</button>
    </>
  );
}

const onChanged = vi.fn();
const onCleared = vi.fn();
function renderActions() {
  return renderWithI18n(
    <FileActionsProvider onChanged={onChanged} onCleared={onCleared}>
      <Buttons />
    </FileActionsProvider>,
  );
}

const folderListing = (folders: Array<{ name: string; path: string }>) => ({
  folders: folders.map((folder) => ({ ...folder, relativePath: folder.path, fileCount: 0, folderCount: 0, sourceKeys: ["n1"], sourceValues: ["本机"] })),
  pagination: { page: 1, pageSize: 50, totalItems: folders.length, totalPages: 1 },
});

describe("FileActionsProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.get.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/files/list")) {
        return url.includes("path=pics") ? folderListing([]) : folderListing([{ name: "docs", path: "docs" }, { name: "pics", path: "pics" }]);
      }
      return {};
    });
  });

  it("renames with the base name selected, accepts spaces and reports server errors inline", async () => {
    mocks.patch.mockRejectedValueOnce(new Error("目标已存在")).mockResolvedValueOnce({ success: "已重命名" });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-rename" }));
    const dialog = screen.getByRole("dialog", { name: "重命名" });
    const input = within(dialog).getByLabelText("新名称") as HTMLInputElement;
    expect(input.value).toBe(photo.name);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, photo.name.lastIndexOf(".")]);
    const confirm = within(dialog).getByRole("button", { name: "重命名" });
    expect(confirm).toBeDisabled();
    fireEvent.change(input, { target: { value: "a/b.png" } });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("名称不能包含");
    expect(confirm).toBeDisabled();
    fireEvent.change(input, { target: { value: "  新的 截图.png " } });
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(mocks.patch).toHaveBeenCalledWith("/api/files/f1", { operation: "rename", newName: "新的 截图.png" }, { expectedTeamId: null });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("目标已存在");
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledWith("success", "已重命名");
  });

  it("moves one entry through the file route into the folder on screen", async () => {
    mocks.patch.mockRejectedValueOnce(new ApiError(409, {
      code: "CONFLICT", error: "待核对", details: { needsReconcile: true },
    })).mockResolvedValue({ success: "ok" });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-move-one" }));
    const dialog = screen.getByRole("dialog", { name: "移动到" });
    // It opens in the entry's own folder, where moving would change nothing.
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith(expect.stringContaining("path=pics"), expect.anything()));
    const confirm = within(dialog).getByRole("button", { name: "移动到此处" });
    await waitFor(() => expect(within(dialog).getByText("所选项目已在此文件夹中，请选择其他文件夹。")).toBeVisible());
    expect(confirm).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: /本机/ }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "docs" }));
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(within(dialog).getByText("待核对")).toBeVisible();
    await act(async () => { fireEvent.click(confirm); });
    expect(mocks.patch).toHaveBeenCalledWith("/api/files/f1", { operation: "move", targetDir: "docs", conflictPolicy: "rename" }, { expectedTeamId: null });
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it("queues several entries and never offers a moved folder as its own destination", async () => {
    mocks.submit.mockResolvedValue({ id: "job" });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-move-folder" }));
    let dialog = screen.getByRole("dialog", { name: "移动到" });
    fireEvent.click(within(dialog).getByRole("button", { name: /本机|全部文件/ }));
    expect(await within(dialog).findByRole("button", { name: "docs" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    fireEvent.click(screen.getByRole("button", { name: "do-move-two" }));
    dialog = screen.getByRole("dialog", { name: "移动到" });
    fireEvent.click(within(dialog).getByRole("button", { name: /本机/ }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "docs" }));
    const confirm = within(dialog).getByRole("button", { name: "移动到此处" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => {
      fireEvent.click(confirm);
    });
    // A move says what happens to a name that is taken, as a copy does: keep both unless told otherwise.
    expect(mocks.submit).toHaveBeenCalledWith({ action: "move", fileEntryIds: ["f1", "f2"], targetDir: "docs", policy: "rename" }, expect.any(String));
    expect(onCleared).toHaveBeenCalledOnce();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("offers a conflict policy on move and sends the chosen one (S3-P2-8)", async () => {
    mocks.patch.mockResolvedValue({ success: "ok" });
    mocks.submit.mockResolvedValue({ id: "job" });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-move-one" }));
    let dialog = screen.getByRole("dialog", { name: "移动到" });
    const policy = within(dialog).getByLabelText("同名项目");
    expect(within(policy).getAllByRole("option").map((option) => option.textContent)).toEqual(["自动改名", "跳过", "覆盖文件、合并目录"]);
    fireEvent.change(policy, { target: { value: "overwrite" } });
    // Replacing on a move is spelled out: the old content becomes a version, the original goes to the bin.
    expect(within(dialog).getByText(/被移动的原件会放入回收站/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: /本机/ }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "docs" }));
    const confirm = within(dialog).getByRole("button", { name: "移动到此处" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(mocks.patch.mock.calls[0]![1].conflictPolicy).toBe("overwrite");

    fireEvent.click(screen.getByRole("button", { name: "do-move-two" }));
    dialog = screen.getByRole("dialog", { name: "移动到" });
    fireEvent.change(within(dialog).getByLabelText("同名项目"), { target: { value: "skip" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /本机/ }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "docs" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "移动到此处" })).toBeEnabled());
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "移动到此处" }));
    });
    expect(mocks.submit).toHaveBeenCalledWith({ action: "move", fileEntryIds: ["f1", "f2"], targetDir: "docs", policy: "skip" }, expect.any(String));
  });

  it("copies with the chosen conflict policy, also into the same folder", async () => {
    mocks.submit.mockResolvedValue({ id: "job" });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-copy" }));
    const dialog = screen.getByRole("dialog", { name: "复制到" });
    const confirm = within(dialog).getByRole("button", { name: "复制到此处" });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.change(within(dialog).getByLabelText("同名项目"), { target: { value: "overwrite" } });
    expect(within(dialog).getByText(/同名文件将被替换/)).toBeVisible();
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(mocks.submit).toHaveBeenCalledWith({ action: "copy", fileEntryIds: ["f1", "f2"], targetDir: "pics", policy: "overwrite" }, expect.any(String));
  });

  it("deletes one entry at once and queues several", async () => {
    mocks.remove.mockResolvedValue({ success: "已删除" });
    mocks.submit.mockResolvedValue({ id: "job" });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-delete-one" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    });
    expect(mocks.remove).toHaveBeenCalledWith("/api/files/f1", { expectedTeamId: null });
    expect(onChanged).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "do-delete-two" }));
    expect(screen.getByText("确认删除选中的 2 个项目？它们会进入回收站。")).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    });
    expect(mocks.submit).toHaveBeenCalledWith({ action: "delete", fileEntryIds: ["f1", "f2"], targetDir: ".", policy: "skip" }, expect.any(String));
    expect(onCleared).toHaveBeenCalledOnce();
  });

  it("says what failed when a server action throws instead of answering", async () => {
    // What a production build hands the browser for anything thrown on the server: a sentence of React's and a digest.
    const redacted = (digest: string) =>
      Object.assign(new Error("Minified React error #441; visit https://react.dev/errors/441 for the full message or use the non-minified dev environment for full errors and additional helpful warnings."), { digest });
    // The second one is the refusal of a permission taken away while the page was open.
    mocks.patch.mockRejectedValueOnce(redacted("2574922165")).mockRejectedValueOnce(redacted("FORBIDDEN"));
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-rename" }));
    let dialog = screen.getByRole("dialog", { name: "重命名" });
    fireEvent.change(within(dialog).getByLabelText("新名称"), { target: { value: "新的.png" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "重命名" }));
    });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("重命名文件条目失败");
    expect(dialog).not.toHaveTextContent("Minified React error");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "重命名" }));
    });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("缺少权限");
    expect(dialog).not.toHaveTextContent("Minified React error");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    mocks.remove.mockRejectedValueOnce(redacted("2574922165"));
    fireEvent.click(screen.getByRole("button", { name: "do-delete-one" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    });
    dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("删除文件条目失败");
    expect(dialog).not.toHaveTextContent("Minified React error");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    mocks.patch.mockRejectedValueOnce(redacted("FORBIDDEN")).mockRejectedValueOnce(redacted("2574922165"));
    fireEvent.click(screen.getByRole("button", { name: "do-move-one" }));
    dialog = screen.getByRole("dialog", { name: "移动到" });
    fireEvent.click(within(dialog).getByRole("button", { name: /本机/ }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "docs" }));
    const confirm = within(dialog).getByRole("button", { name: "移动到此处" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(dialog).toHaveTextContent("缺少权限");
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(dialog).toHaveTextContent("移动文件失败");
    expect(dialog).not.toHaveTextContent("Minified React error");
  });

  it("shows nothing of the router's signal when the session ran out under a dialog", async () => {
    // The action redirected to the sign-in page; the router is already going there.
    mocks.patch.mockRejectedValueOnce(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/login?next=%2F;307;" }));
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-rename" }));
    const dialog = screen.getByRole("dialog", { name: "重命名" });
    fireEvent.change(within(dialog).getByLabelText("新名称"), { target: { value: "新的.png" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "重命名" }));
    });
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("NEXT_REDIRECT");
  });

  it("creates a quick share only after confirmation and shows the link", async () => {
    mocks.post.mockImplementation(async (url: string) => (url === "/api/share-links" ? { token: "tok123" } : {}));
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-share" }));
    const dialog = screen.getByRole("dialog", { name: /创建临时公开分享/ });
    expect(mocks.post).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "创建临时链接" }));
    });
    expect(mocks.post).toHaveBeenCalledWith("/api/share-links", { fileEntryId: "f1", quick: true, requestId: expect.any(String) }, undefined);
    expect(within(dialog).getByText(`${window.location.origin}/share/tok123`)).toBeVisible();
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/share/tok123`);
    // The question has been answered: the dialog is named for what it now shows.
    expect(screen.getByRole("dialog", { name: "分享链接" })).toBe(dialog);
  });

  // A console reached by its address over plain HTTP has no Clipboard API: the link was not copied there.
  it("copies the new link on a page without the Clipboard API, and says when nothing could copy", async () => {
    mocks.post.mockImplementation(async (url: string) => (url === "/api/share-links" ? { token: "tok123" } : {}));
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const execCommand = (document as { execCommand?: unknown }).execCommand;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const copied: string[] = [];
    let allowed = true;
    (document as { execCommand?: unknown }).execCommand = vi.fn(() => {
      const field = document.activeElement;
      if (allowed && field instanceof HTMLTextAreaElement) copied.push(field.value);
      return allowed;
    });
    try {
      renderActions();
      fireEvent.click(screen.getByRole("button", { name: "do-share" }));
      const dialog = screen.getByRole("dialog", { name: /创建临时公开分享/ });
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "创建临时链接" }));
      });
      const url = `${window.location.origin}/share/tok123`;
      expect(copied).toEqual([url]);
      expect(within(dialog).getByText("分享链接已生成并复制")).toBeVisible();
      expect(within(dialog).getByRole("button", { name: "已复制" })).toBeVisible();

      // The browser refuses: the button goes back to offering the copy, and the link stays to copy by hand.
      allowed = false;
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "已复制" }));
      });
      expect(within(dialog).getByRole("button", { name: "复制链接" })).toBeVisible();
      expect(within(dialog).getByText("分享链接已生成")).toBeVisible();
      expect(within(dialog).getByText("复制失败，请选择并复制链接")).toBeVisible();
      expect(within(dialog).getByText(url)).toBeVisible();
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
      (document as { execCommand?: unknown }).execCommand = execCommand;
    }
  });

  // Several files selected in the drive had no share action at all.
  it("shares several selected files with one request and lists a link for each", async () => {
    mocks.post.mockImplementation(async (url: string) => (url === "/api/share-links"
      ? { shares: [{ fileEntryId: "f1", share: { name: photo.name }, token: "tokA" }, { fileEntryId: "f2", share: { name: "report.pdf" }, token: "tokB" }] }
      : {}));
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-share-two" }));
    const dialog = screen.getByRole("dialog", { name: "为 2 个文件创建临时公开分享？" });
    expect(within(dialog).getByText(photo.name)).toBeVisible();
    expect(within(dialog).getByText("report.pdf")).toBeVisible();
    expect(mocks.post).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "创建 2 个临时链接" }));
    });

    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.post).toHaveBeenCalledWith("/api/share-links", { fileEntryIds: ["f1", "f2"], quick: true, requestId: expect.any(String) }, undefined);
    const origin = window.location.origin;
    expect(within(dialog).getByText(`${origin}/share/tokA`)).toBeVisible();
    expect(within(dialog).getByText(`${origin}/share/tokB`)).toBeVisible();
    // All of them at once, each under the name of its file.
    const everything = `${photo.name}\n${origin}/share/tokA\n\nreport.pdf\n${origin}/share/tokB`;
    expect(writeText).toHaveBeenLastCalledWith(everything);
    expect(within(dialog).getByText("已生成 2 个分享链接并全部复制")).toBeVisible();
    expect(screen.getByRole("dialog", { name: "2 个分享链接" })).toBe(dialog);

    // One link by itself, then all again.
    await act(async () => {
      fireEvent.click(within(dialog).getAllByRole("button", { name: "复制链接" })[1]!);
    });
    expect(writeText).toHaveBeenLastCalledWith(`${origin}/share/tokB`);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /复制全部|已全部复制/ }));
    });
    expect(writeText).toHaveBeenLastCalledWith(everything);
  });

  it("keeps the dialog open with the server's reason when sharing several files is refused", async () => {
    mocks.post.mockImplementation(async (url: string) => {
      if (url === "/api/share-links") throw new Error("没有此存储节点或路径的访问授权");
      return {};
    });
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-share-two" }));
    const dialog = screen.getByRole("dialog", { name: "为 2 个文件创建临时公开分享？" });

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "创建 2 个临时链接" }));
    });

    expect(within(dialog).getByText("没有此存储节点或路径的访问授权")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "创建 2 个临时链接" })).toBeEnabled();
  });

  it("says how many files one share may hold instead of offering to create more", async () => {
    renderActions();
    fireEvent.click(screen.getByRole("button", { name: "do-share-too-many" }));
    const dialog = screen.getByRole("dialog", { name: "为 51 个文件创建临时公开分享？" });

    expect(within(dialog).getByText(/一次最多分享 50 个文件，当前选中了 51 个/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: /创建 51 个临时链接/ })).toBeNull();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("extracts an archive into a new folder and refreshes, or says why it could not", async () => {
    mocks.post.mockResolvedValueOnce({ message: "已解压 2 个文件到文件夹“site”", folder: "downloads/site" });
    renderActions();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "do-extract" }));
    });
    expect(mocks.post).toHaveBeenCalledWith("/api/files/extract", {
      nodeId: "n1", relativePath: "downloads/site.zip", driver: "LOCAL", name: "site.zip",
    });
    expect(mocks.toast).toHaveBeenCalledWith("success", "已解压 2 个文件到文件夹“site”");
    expect(onChanged).toHaveBeenCalledOnce();

    mocks.post.mockRejectedValueOnce(new Error("压缩包内含不安全的路径（../x），未解压任何内容"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "do-extract" }));
    });
    expect(mocks.toast).toHaveBeenLastCalledWith("error", "压缩包内含不安全的路径（../x），未解压任何内容");
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("stars and edits tags through the preferences API", async () => {
    mocks.get.mockResolvedValue({ items: [{ favorite: false, tags: ["工作"] }] });
    renderActions();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "do-unstar" }));
    });
    expect(mocks.patch).toHaveBeenCalledWith("/api/files/preferences", { fileEntryId: "f1", favorite: false });
    expect(onChanged).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "do-tags" }));
    const dialog = screen.getByRole("dialog", { name: "收藏与标签" });
    const tags = within(dialog).getByLabelText("标签") as HTMLInputElement;
    await waitFor(() => expect(tags.value).toBe("工作"));
    fireEvent.change(tags, { target: { value: "工作，文档, 截图" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    });
    expect(mocks.patch).toHaveBeenLastCalledWith("/api/files/preferences", {
      fileEntryId: "f1", favorite: false, tags: ["工作", "文档", "截图"],
    });
  });
});
