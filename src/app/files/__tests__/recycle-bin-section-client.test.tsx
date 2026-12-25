import { act, fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), restore: vi.fn(), purge: vi.fn(), empty: vi.fn(), toast: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: mocks.push }) }));
vi.mock("@/lib/http/api-client", () => ({
  api: {
    post: mocks.restore,
    delete: (url: string, options: unknown) => url === "/api/files/recycle-bin" ? mocks.empty(url, options) : mocks.purge(url, options),
  },
}));
vi.mock("@/components/toast-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/toast-provider")>()),
  useToast: () => ({ addToast: mocks.toast }),
}));
vi.mock("../restore-button", () => ({
  RestoreButton: ({ onRefresh }: { onRefresh?: () => void }) => <button type="button" onClick={onRefresh}>Restore fixture</button>,
}));
vi.mock("../permanent-delete-button", () => ({
  PermanentDeleteButton: ({ onRefresh }: { onRefresh?: () => void }) => <button type="button" onClick={onRefresh}>Delete fixture</button>,
}));

import { RecycleBinSectionClient, type DeletedEntryProp } from "../recycle-bin-section-client";

const entries: DeletedEntryProp[] = [
  { id: "entry-1", name: "obsolete.txt", entryType: "FILE", relativePath: "docs/obsolete.txt", size: 12, mimeType: "text/plain", deletedAt: "2026-10-20T06:31:00.000Z", storageNodeName: "本机存储" },
  { id: "entry-2", name: "old-photos", entryType: "DIRECTORY", relativePath: "old-photos", size: null, storageNodeName: "东京 VPS" },
  { id: "entry-3", name: "draft.md", entryType: "FILE", relativePath: "draft.md", size: 2048 },
];

describe("RecycleBinSectionClient", () => {
  beforeEach(() => Object.values(mocks).forEach((mock) => mock.mockReset()));

  it.each(["Restore fixture", "Delete fixture"])("removes a completed entry immediately after %s", (actionName) => {
    render(<RecycleBinSectionClient canDelete deletedEntries={[entries[0]!]} />);
    fireEvent.click(screen.getAllByRole("button", { name: actionName })[0]!);
    expect(screen.queryByText("obsolete.txt")).not.toBeInTheDocument();
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("lists a deleted folder once and says how much went with it (S3-P2-1)", () => {
    // Five thousand rows for one deleted folder; now the folder, with its count.
    const folder: DeletedEntryProp = { id: "dir", name: "old-photos", entryType: "DIRECTORY", relativePath: "old-photos", size: null, storageNodeId: "node-1", deleteBatchId: "batch-1", childCount: 5000 };
    render(<RecycleBinSectionClient canDelete deletedEntries={[folder, entries[0]!]} pagination={{ page: 1, pageSize: 50, totalItems: 2 }} />);
    expect(within(screen.getByRole("table")).getByText("含 5000 项，随文件夹一并恢复或删除")).toBeInTheDocument();
    expect(screen.getByText(/^共 2 个已删除条目，文件夹连同其中内容计为一项。/)).toBeVisible();
    // A file, and a folder that was empty, say nothing of the kind.
    expect(screen.getAllByText(/随文件夹一并恢复或删除/)).toHaveLength(2);
  });

  it("narrows the bin to one storage node through the address (S3-P2-1)", () => {
    const nodes = [{ id: "node-1", name: "本机存储" }, { id: "node-2", name: "东京 VPS" }];
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} nodes={nodes} nodeId={null} pagination={{ page: 3, pageSize: 50, totalItems: 120 }} />);
    const filter = screen.getByLabelText("存储节点");
    expect(within(filter).getAllByRole("option").map((option) => option.textContent)).toEqual(["全部存储节点", "本机存储", "东京 VPS"]);
    fireEvent.change(filter, { target: { value: "node-2" } });
    // Back to the first page of that node.
    expect(mocks.push).toHaveBeenCalledWith(expect.stringMatching(/\?nodeId=node-2&page=1$/), { scroll: false });
    fireEvent.change(filter, { target: { value: "" } });
    expect(mocks.push).toHaveBeenLastCalledWith(expect.stringMatching(/\?page=1$/), { scroll: false });
  });

  it("shows no filter where there is one node and nothing to choose", () => {
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} nodes={[{ id: "node-1", name: "本机存储" }]} />);
    expect(screen.queryByLabelText("存储节点")).not.toBeInTheDocument();
  });

  it("empties the bin of the chosen node in rounds, after one confirmation (S3-P2-1)", async () => {
    mocks.empty
      .mockResolvedValueOnce({ deleted: 40, failed: 1, failures: ["held.txt: 该存储节点正在执行其他文件操作"], cursor: "2:entry-40" })
      .mockResolvedValueOnce({ deleted: 12, failed: 0, failures: [], cursor: null });
    const nodes = [{ id: "node-1", name: "本机存储" }, { id: "node-2", name: "东京 VPS" }];
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} nodes={nodes} nodeId="node-2" pagination={{ page: 1, pageSize: 50, totalItems: 5000 }} />);

    fireEvent.click(screen.getByRole("button", { name: "清空回收站" }));
    // The confirmation names the node and the number, and nothing is deleted before it.
    expect(screen.getByText("永久删除“东京 VPS”在回收站中的全部 5000 项？文件夹会连同其中内容一并删除，此操作不可恢复。")).toBeVisible();
    expect(mocks.empty).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "清空回收站" }));
    });

    expect(mocks.empty).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.empty.mock.calls.map((call) => JSON.parse(call[1].body));
    expect(first).toEqual({ storageNodeId: "node-2" });
    // The second round continues where the first stopped, past what it could not delete.
    expect(second).toEqual({ storageNodeId: "node-2", cursor: "2:entry-40" });
    expect(mocks.toast).toHaveBeenCalledWith("warning", "已永久删除 52 项，另有 1 项未能删除");
    expect(screen.getByText("held.txt: 该存储节点正在执行其他文件操作")).toBeInTheDocument();
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("empties the whole bin when no node is chosen, and says so when it is done", async () => {
    mocks.empty.mockResolvedValueOnce({ deleted: 3, failed: 0, failures: [], cursor: null });
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} pagination={{ page: 1, pageSize: 50, totalItems: 3 }} />);
    fireEvent.click(screen.getByRole("button", { name: "清空回收站" }));
    expect(screen.getByText("永久删除回收站中的全部 3 项？文件夹会连同其中内容一并删除，此操作不可恢复。")).toBeVisible();
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "清空回收站" }));
    });
    expect(mocks.empty).toHaveBeenCalledWith("/api/files/recycle-bin", { body: "{}", expectedTeamId: null });
    expect(mocks.toast).toHaveBeenCalledWith("success", "已清空回收站，永久删除 3 项");
  });

  it("stops on a refusal of the whole action instead of asking again and again", async () => {
    mocks.empty.mockRejectedValue(new Error("没有删除权限"));
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} pagination={{ page: 1, pageSize: 50, totalItems: 3 }} />);
    fireEvent.click(screen.getByRole("button", { name: "清空回收站" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "清空回收站" }));
    });
    expect(mocks.empty).toHaveBeenCalledTimes(1);
    expect(screen.getByText("没有删除权限")).toBeInTheDocument();
  });

  it("offers no emptying to someone who may not delete, or of an empty bin", () => {
    const { unmount } = render(<RecycleBinSectionClient canDelete={false} deletedEntries={entries} />);
    expect(screen.queryByRole("button", { name: "清空回收站" })).not.toBeInTheDocument();
    unmount();
    render(<RecycleBinSectionClient canDelete deletedEntries={[]} />);
    expect(screen.queryByRole("button", { name: "清空回收站" })).not.toBeInTheDocument();
  });

  it("shows where each entry came from and when it was deleted", () => {
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("本机存储 · /docs/obsolete.txt")).toBeInTheDocument();
    expect(within(table).getByText("2026/10/20 14:31")).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "删除时间" })).toBeInTheDocument();
  });

  it("restores several entries and keeps the ones that failed selected", async () => {
    mocks.restore.mockImplementation(async (url: string) => {
      if (url.endsWith("/entry-2")) throw new Error("原位置已有同名项目");
      return { success: "ok" };
    });
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} />);
    const table = screen.getByRole("table");
    fireEvent.click(within(table).getByRole("checkbox", { name: "选择 obsolete.txt" }));
    fireEvent.click(within(table).getByRole("checkbox", { name: "选择 old-photos" }));
    const bar = screen.getByRole("region", { name: "回收站批量操作" });
    expect(bar).toHaveTextContent("已选 2 项");
    await act(async () => {
      fireEvent.click(within(bar).getByRole("button", { name: "恢复所选" }));
    });
    expect(mocks.restore).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("obsolete.txt")).not.toBeInTheDocument();
    expect(within(screen.getByRole("table")).getByRole("checkbox", { name: "选择 old-photos" })).toBeChecked();
    expect(screen.getByText("old-photos: 原位置已有同名项目")).toBeInTheDocument();
    expect(mocks.toast).toHaveBeenCalledWith("warning", "已恢复 1 项");
  });

  it("says which of several restored entries came back under another name, as one restore does", async () => {
    mocks.restore.mockImplementation(async (url: string) => url.endsWith("/entry-1")
      ? { success: "ok", renamedTo: "obsolete (2).txt" }
      : { success: "ok" });
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} />);
    const table = screen.getByRole("table");
    fireEvent.click(within(table).getByRole("checkbox", { name: "选择 obsolete.txt" }));
    fireEvent.click(within(table).getByRole("checkbox", { name: "选择 draft.md" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "恢复所选" }));
    });
    expect(mocks.toast).toHaveBeenCalledWith("success", "已恢复 2 项；原位置已有同名文件，这些恢复成了别的名字：obsolete.txt → obsolete (2).txt", { duration: 12_000 });
  });

  it("keeps the failures and their selection when the refreshed list arrives", async () => {
    // The page keyed the list on its entries, so the refresh after a partly
    // failed batch remounted it and the failure details were gone.
    mocks.restore.mockImplementation(async (url: string) => {
      if (url.endsWith("/entry-2")) throw new Error("原始文件已不存在");
      return { success: "ok" };
    });
    const { rerender } = render(<RecycleBinSectionClient canDelete deletedEntries={entries} />);
    const table = screen.getByRole("table");
    fireEvent.click(within(table).getByRole("checkbox", { name: "选择 obsolete.txt" }));
    fireEvent.click(within(table).getByRole("checkbox", { name: "选择 old-photos" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "恢复所选" }));
    });
    rerender(<RecycleBinSectionClient canDelete deletedEntries={entries.slice(1)} />);
    expect(screen.getByText("old-photos: 原始文件已不存在")).toBeInTheDocument();
    expect(within(screen.getByRole("table")).getByRole("checkbox", { name: "选择 old-photos" })).toBeChecked();
  });

  it("does not report what a selected folder already took care of", async () => {
    // Restoring the folder restores the file deleted with it; restoring the
    // file afterwards failed as "not in the recycle bin" and the batch warned.
    mocks.restore.mockResolvedValue({ success: "ok" });
    const folder: DeletedEntryProp = { id: "dir", name: "reports", entryType: "DIRECTORY", relativePath: "reports", size: null, storageNodeId: "node-1", deleteBatchId: "batch-1" };
    const child: DeletedEntryProp = { id: "child", name: "q3.txt", entryType: "FILE", relativePath: "reports/q3.txt", size: 3, storageNodeId: "node-1", deleteBatchId: "batch-1" };
    const subfolder = { ...folder, id: "subdir", relativePath: "reports/2026" };
    const grandchild = { ...child, relativePath: "reports/2026/q3.txt" };
    render(<RecycleBinSectionClient canDelete deletedEntries={[subfolder, grandchild, folder]} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "全选回收站项目" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "恢复所选" }));
    });
    expect(mocks.restore).toHaveBeenCalledOnce();
    expect(mocks.restore.mock.calls[0]![0].split("/").at(-1)).toBe("dir");
    expect(mocks.toast).toHaveBeenCalledWith("success", "已恢复 1 项");
  });

  it("restores a file deleted before its folder on its own", async () => {
    // Deleted first, then its folder: two operations. Restoring the folder
    // leaves the file in the recycle bin, yet the batch skipped it, cleared
    // its selection and reported success.
    mocks.restore.mockResolvedValue({ success: "ok" });
    const folder: DeletedEntryProp = { id: "dir", name: "reports", entryType: "DIRECTORY", relativePath: "reports", size: null, storageNodeId: "node-1", deleteBatchId: "batch-2" };
    const child: DeletedEntryProp = { id: "child", name: "q3.txt", entryType: "FILE", relativePath: "reports/q3.txt", size: 3, storageNodeId: "node-1", deleteBatchId: "batch-1" };
    render(<RecycleBinSectionClient canDelete deletedEntries={[child, folder]} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "全选回收站项目" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "恢复所选" }));
    });
    expect(mocks.restore.mock.calls.map((call) => call[0].split("/").at(-1)).sort()).toEqual(["child", "dir"]);
    expect(mocks.toast).toHaveBeenCalledWith("success", "已恢复 2 项");
  });

  it("purges a selected independent child batch before its enclosing folder", async () => {
    mocks.purge.mockResolvedValue({ success: "ok" });
    const folder: DeletedEntryProp = { id: "dir", name: "reports", entryType: "DIRECTORY", relativePath: "reports", size: null, storageNodeId: "node-1", deleteBatchId: "batch-2" };
    const child: DeletedEntryProp = { id: "child", name: "q3.txt", entryType: "FILE", relativePath: "reports/q3.txt", size: 3, storageNodeId: "node-1", deleteBatchId: "batch-1" };
    render(<RecycleBinSectionClient canDelete deletedEntries={[child, folder]} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "全选回收站项目" }));
    fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "永久删除所选" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    });
    expect(mocks.purge.mock.calls.map((call) => call[0].split("/").at(-1))).toEqual(["child", "dir"]);
  });

  it("still handles a covered entry itself when its folder failed", async () => {
    mocks.restore.mockImplementation(async (url: string) => {
      if (url.endsWith("/dir")) throw new Error("原位置已有同名项目");
      return { success: "ok" };
    });
    const folder: DeletedEntryProp = { id: "dir", name: "reports", entryType: "DIRECTORY", relativePath: "reports", size: null, storageNodeId: "node-1", deleteBatchId: "batch-1" };
    const child: DeletedEntryProp = { id: "child", name: "q3.txt", entryType: "FILE", relativePath: "reports/q3.txt", size: 3, storageNodeId: "node-1", deleteBatchId: "batch-1" };
    render(<RecycleBinSectionClient canDelete deletedEntries={[child, folder]} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "全选回收站项目" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "恢复所选" }));
    });
    expect(mocks.restore.mock.calls.map((call) => call[0].split("/").at(-1))).toEqual(["dir", "child"]);
  });

  it("says what failed for each entry when the action throws instead of answering", async () => {
    // What a production build hands the browser for anything thrown on the server: a sentence of React's and a digest.
    const redacted = (digest: string) =>
      Object.assign(new Error("Minified React error #441; visit https://react.dev/errors/441 for the full message or use the non-minified dev environment for full errors and additional helpful warnings."), { digest });
    mocks.restore.mockRejectedValueOnce(redacted("2574922165")).mockRejectedValueOnce(redacted("FORBIDDEN"));
    render(<RecycleBinSectionClient canDelete deletedEntries={entries.slice(0, 2)} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "全选回收站项目" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "恢复所选" }));
    });
    expect(screen.getByText("obsolete.txt: 恢复文件条目失败")).toBeInTheDocument();
    expect(screen.getByText("old-photos: 缺少权限")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Minified React error");
  });

  it("stops without a word when the session ran out during a batch", async () => {
    // The action redirected to the sign-in page: the router is already going there, and every later entry would
    // only be told the same.
    mocks.purge.mockRejectedValue(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/login?next=%2F;307;" }));
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "全选回收站项目" }));
    fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "永久删除所选" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    });
    expect(mocks.purge).toHaveBeenCalledOnce();
    expect(document.body).not.toHaveTextContent("NEXT_REDIRECT");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("asks before purging the selection for good", async () => {
    mocks.purge.mockResolvedValue({ success: "ok" });
    render(<RecycleBinSectionClient canDelete deletedEntries={entries} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "全选回收站项目" }));
    fireEvent.click(within(screen.getByRole("region", { name: "回收站批量操作" })).getByRole("button", { name: "永久删除所选" }));
    expect(mocks.purge).not.toHaveBeenCalled();
    expect(screen.getByText("永久删除选中的 3 项？此操作不可恢复。")).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    });
    expect(mocks.purge).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(mocks.toast).toHaveBeenCalledWith("success", "已永久删除 3 项");
  });

  it("offers no selection without delete permission", () => {
    render(<RecycleBinSectionClient canDelete={false} deletedEntries={entries} />);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });
});
