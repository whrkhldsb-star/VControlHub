import { useState } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
import { FolderBrowser } from "../folder-destination-picker";

const fetchMock = vi.hoisted(() => vi.fn());
const createFolderMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ api: { get: fetchMock, post: createFolderMock } }));
const root = { folders: [{ path: "docs", relativePath: "docs", name: "Documents" }],
  pagination: { page: 1, pageSize: 50, totalItems: 51, totalPages: 2 } };

function Harness({ onReady, disabled, allowCreate }: { onReady?: (ready: boolean) => void; disabled?: Set<string>; allowCreate?: boolean }) {
  const [path, setPath] = useState("");
  return (
    <>
      <FolderBrowser nodeId="node-1" nodeName="Local" path={path} onPathChange={setPath} onReadyChange={onReady} disabledPaths={disabled} allowCreate={allowCreate} />
      <output data-testid="path">{path}</output>
    </>
  );
}

describe("FolderBrowser", () => {
  beforeEach(() => { fetchMock.mockReset(); createFolderMock.mockReset(); });

  it("creates a folder where the items are going and opens it (S3-P2-8)", async () => {
    fetchMock.mockResolvedValue(root);
    createFolderMock.mockRejectedValueOnce(new Error("文件夹已存在")).mockResolvedValueOnce({ success: "ok" });
    renderWithI18n(<Harness allowCreate />);
    fireEvent.click(await screen.findByRole("button", { name: "Documents" }));
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("docs"));
    fireEvent.click(await screen.findByRole("button", { name: "新建文件夹" }));
    const name = screen.getByLabelText("文件夹名称");
    await waitFor(() => expect(name).toHaveFocus());
    // Nothing to create yet.
    expect(screen.getByRole("button", { name: "创建" })).toBeDisabled();
    fireEvent.change(name, { target: { value: " 2026 报表 " } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建" }));
    });
    // A refusal is shown beside the field and the picker stays where it is.
    expect(screen.getByRole("alert")).toHaveTextContent("文件夹已存在");
    expect(screen.getByTestId("path")).toHaveTextContent("docs");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建" }));
    });
    expect(createFolderMock).toHaveBeenLastCalledWith("/api/files/folders", {
      storageNodeId: "node-1", currentPath: "docs", folderName: "2026 报表",
    }, { expectedTeamId: null });
    // The new folder becomes the destination on screen.
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("docs/2026 报表"));
    expect(screen.queryByLabelText("文件夹名称")).not.toBeInTheDocument();
  });

  it("offers no folder creation where it was not asked for", async () => {
    fetchMock.mockResolvedValue(root);
    renderWithI18n(<Harness />);
    await screen.findByRole("button", { name: "Documents" });
    expect(screen.queryByRole("button", { name: "新建文件夹" })).not.toBeInTheDocument();
  });

  it("loads a scoped listing and reports when the folder on screen can be chosen", async () => {
    fetchMock.mockResolvedValue(root);
    const onReady = vi.fn();
    renderWithI18n(<Harness onReady={onReady} />);
    await screen.findByRole("button", { name: "Documents" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/files/list?nodeId=node-1&page=1&pageSize=50");
    // Readiness is reported from an effect after that render.
    await waitFor(() => expect(onReady).toHaveBeenLastCalledWith(true));
  });

  it("navigates down and back up without changing the storage node", async () => {
    fetchMock.mockResolvedValueOnce(root).mockResolvedValueOnce({ folders: [] }).mockResolvedValueOnce(root);
    renderWithI18n(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Documents" }));
    await screen.findByText("此页没有子文件夹");
    expect(fetchMock.mock.calls[1]?.[0]).toContain("path=docs");
    expect(fetchMock.mock.calls[1]?.[0]).toContain("nodeId=node-1");
    expect(screen.getByTestId("path")).toHaveTextContent("docs");
    fireEvent.click(screen.getByRole("button", { name: "返回上一层" }));
    await screen.findByRole("button", { name: "Documents" });
    expect(fetchMock.mock.calls[2]?.[0]).not.toContain("path=");
  });

  it("can retry a failed listing and is not ready while it fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(root);
    const onReady = vi.fn();
    renderWithI18n(<Harness onReady={onReady} />);
    await screen.findByText("offline");
    expect(onReady).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("button", { name: "Documents" });
    // Readiness is reported from an effect after that render.
    await waitFor(() => expect(onReady).toHaveBeenLastCalledWith(true));
  });

  it("paginates folders without repeatedly syncing the remote node", async () => {
    fetchMock.mockResolvedValueOnce(root).mockResolvedValueOnce({ folders: [{ name: "Later folder", path: "later" }],
      pagination: { page: 2, pageSize: 50, totalItems: 51 } });
    renderWithI18n(<Harness />);
    await screen.findByRole("button", { name: "Documents" });
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await screen.findByRole("button", { name: "Later folder" });
    expect(fetchMock.mock.calls[1]?.[0]).toContain("page=2");
    expect(fetchMock.mock.calls[1]?.[0]).toContain("sync=0");
  });

  it("disables folders that cannot be a destination", async () => {
    fetchMock.mockResolvedValue(root);
    renderWithI18n(<Harness disabled={new Set(["docs"])} />);
    expect(await screen.findByRole("button", { name: "Documents" })).toBeDisabled();
  });

  it("aborts loading when the browser unmounts", async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const { unmount } = renderWithI18n(<Harness />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const signal = fetchMock.mock.calls[0]?.[1].signal as AbortSignal;
    await act(async () => { unmount(); });
    expect(signal.aborted).toBe(true);
  });
});
