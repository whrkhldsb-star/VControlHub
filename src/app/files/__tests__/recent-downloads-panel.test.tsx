import { baseData, file, mocks, respondWith, twoNodes } from "./files-browser-fixtures";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { RecentDownloadsPanel } from "../recent-downloads-panel";
import { FilesRecentDownloadsClient } from "../recent-downloads/recent-downloads-client";
import { FilesBrowserSpa } from "../files-browser-spa";

const downloads = [{
  id: "task_1",
  fileName: "app.zip",
  path: "releases/2026",
  completedAt: "2026-07-14T10:00:00.000Z",
  storageNode: { id: "node_2", name: "东京存储", driver: "SFTP" },
}];

describe("RecentDownloadsPanel", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));

  const records = [
    { ...downloads[0]!, id: "local", fileName: "local.zip", storageNode: twoNodes[0]! },
    { ...downloads[0]!, id: "remote", fileName: "remote.zip", storageNode: twoNodes[1]! },
    { ...downloads[0]!, id: "root", fileName: "root.zip", storageNode: twoNodes[1]!, path: "" },
  ];
  it.each(records)("opens $fileName in its own node and folder, including the root", async (record) => {
    vi.mocked(fetch).mockResolvedValueOnce(respondWith({ downloads: records }));
    const panel = renderWithI18n(<FilesRecentDownloadsClient />);
    expect(screen.getByText("正在加载最近下载…")).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(record.fileName) }));
    const target = new URL(mocks.push.mock.calls[0]![0], window.location.origin);
    expect(target.pathname).toBe("/files");
    expect(target.searchParams.get("path")).toBe(record.path || null);
    expect(target.searchParams.get("nodeId")).toBe(record.storageNode.id);
    panel.unmount();

    vi.mocked(fetch).mockImplementationOnce(async input => {
      const params = new URL(String(input), window.location.origin).searchParams;
      const nodeId = params.get("nodeId");
      const path = params.get("path") ?? "";
      const files = records.filter(row => row.storageNode.id === nodeId && row.path === path)
        .map(row => file(row.id, row.fileName, { storageNodeId: nodeId }));
      return respondWith({ ...baseData, nodes: twoNodes, nodeIdFilter: nodeId, currentPath: path, files });
    });
    renderWithI18n(<FilesBrowserSpa initialData={{ ...baseData, nodes: twoNodes }} />);
    const previous = window.location.href;
    try {
      window.history.replaceState(null, "", target);
      act(() => { window.dispatchEvent(new PopStateEvent("popstate")); });
      await waitFor(() => expect(screen.getByTestId("file-list").textContent).toBe(record.fileName));
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("shows empty and error states and supports refresh", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ downloads: [] }) } as Response)
      .mockResolvedValueOnce({ ok: false, json: async () => ({ error: "boom" }) } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ downloads }) } as Response);

    renderWithI18n(<RecentDownloadsPanel onNavigate={vi.fn()} />, { locale: "zh" });
    expect(await screen.findByText("暂无最近完成的下载")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "刷新最近下载" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("最近下载加载失败");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /app\.zip/ })).toBeVisible());
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it("renders English copy", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ downloads: [] }) } as Response);
    renderWithI18n(<RecentDownloadsPanel onNavigate={vi.fn()} />, { locale: "en" });
    expect(await screen.findByText("No recently completed downloads")).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh recent downloads" })).toBeVisible();
  });
});
