import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { OperationTask } from "@/lib/operation-task/dto";
import { openRowMenuItem } from "@/test/row-actions";
import { OperationTaskListClient } from "../operation-task-list-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }));

beforeEach(() => {
  window.history.replaceState({}, "", "/operation-tasks");
  vi.resetAllMocks();
  vi.mocked(api.get).mockResolvedValue({ tasks: [] });
});

async function confirm(kind: NonNullable<OperationTask["action"]>["kind"], name: string) {
  const task: OperationTask = {
    id: "job:executor", source: "job", sourceId: "executor", title: "Daily archive",
    status: kind === "cancelDownload" ? "running" : "failed",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    href: kind === "retryBackup" ? "/backups?record=src" : "/downloads?taskId=src",
    action: { kind, id: "src&more" },
  };
  const user = userEvent.setup();
  renderWithI18n(<OperationTaskListClient initialTasks={[task]} />);
  await user.click(await openRowMenuItem(user, name));
  expect(api.post).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name }));
}

it("cancels the download by its own id without purging it", async () => {
  await confirm("cancelDownload", "取消下载");
  expect(api.delete).toHaveBeenCalledWith("/api/downloads?taskId=src%26more");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("submits a backup retry against the source record and refreshes the task list", async () => {
  await confirm("retryBackup", "重试备份");
  expect(api.post).toHaveBeenCalledWith("/api/backups/src%26more/retry");
  await waitFor(() => expect(screen.queryByText("Daily archive")).toBeNull());
});

it("reloads the authorized download on demand and retains the chosen drive", async () => {
  vi.mocked(api.get).mockResolvedValueOnce({ tasks: [{
    id: "src&more", status: "FAILED", url: "https://files.invalid/file", serverId: "target",
    directStorageNodeId: "drive", targetPath: "/public", category: "software", maxSpeedKb: 128,
  }] });
  await confirm("retryDownload", "重试下载");
  expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe("/api/downloads?taskId=src%26more");
  expect(api.post).toHaveBeenCalledWith("/api/downloads", {
    url: "https://files.invalid/file", serverId: "target", storageNodeId: "drive",
    targetPath: "/public", category: "software", maxSpeedKb: 128,
  });
});

it("keeps the dialog open if the selected download no longer qualifies for retry", async () => {
  vi.mocked(api.get).mockResolvedValueOnce({ tasks: [{ id: "src&more", status: "COMPLETED" }] });
  await confirm("retryDownload", "重试下载");
  expect(await within(screen.getByRole("dialog")).findByText(/状态已改变/)).toBeVisible();
  expect(api.post).not.toHaveBeenCalled();
});
