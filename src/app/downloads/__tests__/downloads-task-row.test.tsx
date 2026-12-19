import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { computePct, DownloadTaskRow } from "../downloads-task-row";
import type { DownloadTask } from "../downloads-shared";

const task: DownloadTask = {
  id: "task_1",
  url: "https://example.com/app.zip",
  serverId: "server_1",
  targetPath: "/srv/cloud/releases/2026 Q3",
  fileName: "app.zip",
  status: "COMPLETED",
  progress: null,
  pid: null,
  errorMessage: null,
  relayMode: false,
  createdAt: "2026-07-14T10:00:00.000Z",
  updatedAt: "2026-07-14T10:00:00.000Z",
  aria2Gid: null,
  category: null,
  maxSpeedKb: null,
  totalBytes: null,
  completedBytes: null,
  downloadSpeed: null,
  fileSize: null,
  isBatch: false,
  batchUrls: null,
  downloadAccess: null,
  server: {
    id: "server_1",
    name: "Tokyo",
    host: "203.0.113.10",
    storageNode: { id: "node_1", basePath: "/srv/cloud" },
  },
  creator: null,
};

describe("DownloadTaskRow file-manager link", () => {
  it.each([
    ["/srv/cloud", "/srv/cloud/releases/2026 Q3"],
    ["C:\\Storage", "/C:/Storage/releases/2026 Q3"],
    ["C:/Storage", "/C:\\Storage/releases/2026 Q3"],
    ["", "/releases/2026 Q3"],
    ["/", "/releases/2026 Q3"],
  ])("opens %s at the completed task's node-relative directory", (basePath, targetPath) => {
    render(<DownloadTaskRow
      task={{ ...task, targetPath, server: { ...task.server, storageNode: { id: "node_1", basePath } } }}
      t={(key) => key === "downloadsPage.action.openFolder" ? "打开文件夹" : key}
      canManage={false}
      busyActions={{}}
      downloadingIds={{}}
      onAction={vi.fn()}
      onDownloadClick={() => vi.fn()}
      onPendingPurge={vi.fn()}
    />);

    expect(screen.getByRole("link", { name: "打开文件夹" })).toHaveAttribute(
      "href",
      "/files?nodeId=node_1&path=releases%2F2026%20Q3",
    );
  });
});

describe("computePct", () => {
  it("is a percentage, as the progress bar and the % label read it", () => {
    expect(computePct("512", "1024")).toBe(50);
    expect(computePct("1024", "1024")).toBe(100);
    expect(computePct("1", "3")).toBe(33.3);
    expect(computePct("0", "1024")).toBe(0);
    expect(computePct("5", "0")).toBe(0);
  });
});

describe("DownloadTaskRow category", () => {
  it("shows a category by its name, as the filter chips and the form do, not by its stored value", () => {
    // The row printed "video" on a Chinese page whose chip reads "视频".
    const t = (key: string) => (key === "downloadsPage.form.category.video" ? "视频" : key);
    const props = { t, canManage: false, busyActions: {}, downloadingIds: {}, onAction: vi.fn(), onDownloadClick: () => vi.fn(), onPendingPurge: vi.fn() };
    const view = render(<DownloadTaskRow task={{ ...task, category: "video" }} {...props} />);
    expect(screen.getByText("视频")).toBeInTheDocument();
    expect(screen.queryByText("video")).not.toBeInTheDocument();
    view.unmount();

    // A value from before the list of categories was fixed is shown as it is.
    render(<DownloadTaskRow task={{ ...task, category: "isos" }} {...props} />);
    expect(screen.getByText("isos")).toBeInTheDocument();
  });
});
