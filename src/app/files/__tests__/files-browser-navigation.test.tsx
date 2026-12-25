import { file, baseData, twoNodes, respondWith } from "./files-browser-fixtures";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FilesBrowserSpa } from "../files-browser-spa";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { expectTouchTarget } from "@/test/ui-assertions";

describe("FilesBrowserSpa", () => {
  it("switches locations from the sidebar and names each node's customer", async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockResolvedValueOnce(respondWith({ ...baseData, nodeIdFilter: "node_sftp_1", currentPath: "", files: [file("r1", "remote.log", { storageNodeDriver: "SFTP" })], nodes: twoNodes }));
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodes: twoNodes }} />);
    const locations = screen.getByRole("region", { name: "存储位置" });
    expect(within(locations).getByText("Acme")).toBeInTheDocument();
    fireEvent.click(within(locations).getByRole("button", { name: /香港 VPS/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/files/list?nodeId=node_sftp_1", expect.any(Object)));
    await waitFor(() => expect(screen.getByText("remote.log")).toBeInTheDocument());
  });

  it("leaves the customer out when every location belongs to the same one", () => {
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodes: [{ id: "node_1", name: "本机存储", driver: "LOCAL", teamName: "平台自用" }] }} />);
    const locations = screen.getByRole("region", { name: "存储位置" });
    expect(within(locations).queryByText("平台自用")).not.toBeInTheDocument();
    // The second line names the kind of location instead.
    expect(within(locations).getByRole("button", { name: /本机存储/ })).toHaveTextContent(/本机存储.*本机/);
  });

  it("filters a long location list", () => {
    const nodes = Array.from({ length: 8 }, (_, index) => ({ id: `n${index}`, name: index === 5 ? "东京归档" : `节点 ${index}`, driver: "SFTP" }));
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodes }} />);
    const locations = screen.getByRole("region", { name: "存储位置" });
    fireEvent.change(within(locations).getByRole("searchbox", { name: "搜索存储节点" }), { target: { value: "东京" } });
    expect(within(locations).getAllByRole("listitem")).toHaveLength(1);
    expect(within(locations).getByText("东京归档")).toBeInTheDocument();
  });

  it("blocks upload and folder creation until a location switch finishes", async () => {
    let resolveSwitch!: (value: Response) => void;
    vi.mocked(globalThis.fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSwitch = resolve; }));
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodes: twoNodes }} />);
    fireEvent.click(within(screen.getByRole("region", { name: "存储位置" })).getByRole("button", { name: /香港 VPS/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "上传" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "新建文件夹" })).toBeDisabled();
    await act(async () => {
      resolveSwitch(respondWith({ ...baseData, currentPath: "", nodeIdFilter: "node_sftp_1", nodes: twoNodes }));
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "上传" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "新建文件夹" })).toBeEnabled();
  });

  it("names the refresh of an SFTP node after the remote and reloads the open folder", async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockResolvedValueOnce(respondWith({ ...baseData, nodeIdFilter: "node_sftp_1", currentPath: "logs", files: [file("f", "fresh.log")], nodes: twoNodes }));
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodeIdFilter: "node_sftp_1", currentPath: "logs", nodes: twoNodes }} />);
    fireEvent.click(screen.getByRole("button", { name: "刷新远端文件" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/files/list?path=logs&nodeId=node_sftp_1", expect.any(Object)));
    await waitFor(() => expect(screen.getByText("fresh.log")).toBeInTheDocument());
  });

  it("adds folder visits to browser history and restores prior folders on back navigation", async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock
      .mockResolvedValueOnce(respondWith({ ...baseData, currentPath: "photos/raw", files: [file("file_raw", "raw.nef")] }))
      .mockResolvedValueOnce(respondWith({ ...baseData, currentPath: "photos", files: [file("file_1", "before.jpg")] }));
    const pushStateSpy = vi.spyOn(window.history, "pushState");
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    fireEvent.click(screen.getByRole("button", { name: "raw" }));
    await waitFor(() => expect(screen.getByText("raw.nef")).toBeInTheDocument());
    expect(pushStateSpy).toHaveBeenCalledWith(null, "", "/files?path=photos%2Fraw&nodeId=node_1");
    await act(async () => {
      window.history.pushState(null, "", "/files?path=photos&nodeId=node_1");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith("/api/files/list?path=photos&nodeId=node_1&pageSize=100&sort=name&direction=asc&sync=0", expect.any(Object)));
    await waitFor(() => expect(screen.getByText("before.jpg")).toBeInTheDocument());
    expect(replaceStateSpy).not.toHaveBeenCalledWith(null, "", "/files?path=photos&nodeId=node_1");
    pushStateSpy.mockRestore();
    replaceStateSpy.mockRestore();
  });

  it("shows node names instead of internal grouped path keys in the breadcrumbs", () => {
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodeIdFilter: "", currentPath: "存储__cmps1rmy/docs", nodes: [{ id: "cmps1rmyabcdef", name: "198.51.100.2", driver: "SFTP" }] }} />);
    const breadcrumbs = screen.getByRole("navigation", { name: "面包屑" });
    expect(within(breadcrumbs).getByText("198.51.100.2")).toBeInTheDocument();
    expect(within(breadcrumbs).getByText("docs")).toHaveAttribute("aria-current", "page");
    expect(screen.queryByText(/存储__cmps1rmy/)).not.toBeInTheDocument();
  });

  it("shows a folder whose name holds a double underscore by its whole name", () => {
    // Every segment was split at "__" as if it named a node: __pycache__ became an empty crumb, my__notes "my".
    const first = renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, currentPath: "app/my__notes/__pycache__" }} />);
    let breadcrumbs = screen.getByRole("navigation", { name: "面包屑" });
    expect(within(breadcrumbs).getByRole("button", { name: "my__notes" })).toBeInTheDocument();
    expect(within(breadcrumbs).getByText("__pycache__")).toHaveAttribute("aria-current", "page");
    first.unmount();

    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodeIdFilter: "", currentPath: "本机__备用__node_1/__tests__", nodes: [{ id: "node_1", name: "本机__备用", driver: "LOCAL" }] }} />);
    breadcrumbs = screen.getByRole("navigation", { name: "面包屑" });
    expect(within(breadcrumbs).getByRole("button", { name: "本机__备用" })).toBeInTheDocument();
    expect(within(breadcrumbs).getByText("__tests__")).toHaveAttribute("aria-current", "page");
  });

  it("folds long breadcrumbs and leads back up one level from the fold", async () => {
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, currentPath: "a/b/c/d/e" }} />);
    const breadcrumbs = screen.getByRole("navigation", { name: "面包屑" });
    expect(within(breadcrumbs).queryByRole("button", { name: "b" })).not.toBeInTheDocument();
    fireEvent.click(within(breadcrumbs).getByRole("button", { name: "…" }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith("/api/files/list?path=a%2Fb%2Fc&nodeId=node_1", expect.any(Object)));
  });

  it("keeps nested folders in the tree collapsed until expanded", () => {
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, currentPath: "" }} />);
    expect(screen.getByRole("button", { name: "photos" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "raw" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开 photos" }));
    expect(screen.getByRole("button", { name: "raw" })).toBeInTheDocument();
  });

  it("hides the sidebar behind a toggle on narrow screens", () => {
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    const toggle = screen.getByRole("button", { name: "展开目录树" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", "files-browser-sidebar");
    expectTouchTarget(toggle);
    expect(toggle.className).toMatch(/lg:hidden/);
    const sidebar = document.getElementById("files-browser-sidebar")!;
    expect(sidebar.className.split(/\s+/)).toEqual(expect.arrayContaining(["hidden", "lg:flex"]));
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "收起目录树" })).toHaveAttribute("aria-expanded", "true");
    expect(sidebar.className.split(/\s+/)).not.toContain("hidden");
    fireEvent.click(screen.getByRole("button", { name: "收起目录树" }));
    expect(sidebar.className.split(/\s+/)).toContain("hidden");
  });

  it("closes the narrow-screen sidebar after navigating from the tree", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(respondWith({ ...baseData, currentPath: "photos" }));
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, currentPath: "" }} />);
    fireEvent.click(screen.getByRole("button", { name: "展开目录树" }));
    fireEvent.click(screen.getByRole("button", { name: "photos" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "展开目录树" })).toHaveAttribute("aria-expanded", "false"));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith("/api/files/list?path=photos&nodeId=node_1", expect.any(Object)));
  });

  it("leaves the recycle bin to the section tabs and does not embed recent downloads", () => {
    renderWithI18n(<FilesBrowserSpa initialData={baseData} />);
    const quick = screen.getByRole("navigation", { name: "快速访问" });
    expect(within(quick).queryByRole("link", { name: /回收站/ })).not.toBeInTheDocument();
    expect(within(quick).getByRole("button", { name: /全部文件/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "最近下载" })).not.toBeInTheDocument();
  });
});
